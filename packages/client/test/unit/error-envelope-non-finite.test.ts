// #301 — a 2xx body carrying an `odata.error` envelope at its root (a proxy or a
// balancer passing 1С's error on with a 200) is a ParseError naming the
// envelope's code and message, never an entity and never rows.
// #303 — NaN / ±Infinity in a write payload: `validateEntity` reports
// `nonFinite`, and the write path refuses it with or without `validateOnWrite`,
// where `JSON.stringify` sent it as `null`.
import { BasicAuth, InvalidArgumentError, ODataV3Client, ParseError } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseV3Collection, parseV3Single } from '../../src/parser.js'
import { type EntitySchema, type MetadataIndex, ValidationError, validateEntity } from '../../src/validate.js'
import { bigintToStringReplacer } from '../../src/write-transform.js'

const TZ = 'Europe/Moscow'
const ENVELOPE = {
  'odata.error': { code: '6', message: { lang: 'ru', value: 'Обнаружены лишние сегменты в запросе!' } },
}

function thrown(fn: () => unknown): ParseError {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(ParseError)
    return e as ParseError
  }
  throw new Error('expected a ParseError')
}

describe('an odata.error envelope in a 2xx body (#301)', () => {
  it('parseV3Single refuses it, naming the code and the message', () => {
    expect(thrown(() => parseV3Single(JSON.stringify(ENVELOPE), { serverTimezone: TZ })).message).toBe(
      'Expected an entity in the response, got an odata.error envelope (code "6"): Обнаружены лишние сегменты в запросе!',
    )
  })

  it('parseV3Collection refuses it with the same message, ahead of the missing value', () => {
    expect(thrown(() => parseV3Collection(JSON.stringify(ENVELOPE), { serverTimezone: TZ })).message).toBe(
      'Expected a "value" array in the collection response, got an odata.error envelope (code "6"): Обнаружены лишние сегменты в запросе!',
    )
    // Even beside a `value` — an error is never read as rows.
    const both = JSON.stringify({ ...ENVELOPE, value: [] })
    expect(() => parseV3Collection(both, { serverTimezone: TZ })).toThrow(ParseError)
  })

  it.each([
    [{ 'odata.error': 'плохо' }, ': плохо'],
    [{ 'odata.error': { code: -1, message: 'bare' } }, ' (code "-1"): bare'],
    [{ 'odata.error': null }, ': Unknown OData error'],
    [{ 'odata.error': {} }, ': Unknown OData error'],
    [{ 'odata.error': [1] }, ': Unknown OData error'],
  ])('tolerates a drifted envelope — %j', (body, tail) => {
    expect(thrown(() => parseV3Single(JSON.stringify(body), { serverTimezone: TZ })).message).toBe(
      `Expected an entity in the response, got an odata.error envelope${tail}`,
    )
  })

  it('an entity without the key reads as before', () => {
    expect(parseV3Single(JSON.stringify({ 'odata.metadata': 'm', Ref_Key: 'a' }), { serverTimezone: TZ })).toEqual({
      Ref_Key: 'a',
    })
  })
})

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const baseUrl = 'http://example.test/odata'
const auth = BasicAuth({ username: 'u', password: 'p' })
const key = '00000000-0000-0000-0000-000000000001'

describe('entity handles over a 200 odata.error (#301)', () => {
  const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ })
  beforeEach(() => {
    const reply = () => HttpResponse.json(ENVELOPE, { status: 200 })
    server.use(http.get(/Catalog_X/, reply), http.post(/Catalog_X/, reply), http.patch(/Catalog_X/, reply))
  })

  it('get(), create() and patch() reject with the ParseError', async () => {
    await expect(client.entity('Catalog_X', key).get()).rejects.toThrow(ParseError)
    await expect(client.entity('Catalog_X').create({ Code: '1' })).rejects.toThrow(/odata\.error envelope/)
    await expect(client.entity('Catalog_X', key).patch({ Code: '1' })).rejects.toThrow(/odata\.error envelope/)
  })

  it('a query over a 200 odata.error rejects too', async () => {
    await expect(client.query('Catalog_X').get()).rejects.toThrow(/odata\.error envelope \(code "6"\)/)
  })
})

const SCHEMA: EntitySchema = {
  properties: {
    Ref_Key: { type: 'Edm.Guid', nullable: false },
    Сумма: { type: 'Edm.Decimal', nullable: false },
    Курс: { type: 'Edm.Double', nullable: true },
    Кратность: { type: 'Edm.Int64', nullable: true },
  },
}

describe('validateEntity — a number that is not finite (#303)', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('%s is a nonFinite issue', (bad) => {
    expect(validateEntity({ Сумма: bad, Курс: bad }, SCHEMA, { missing: 'ignore' })).toEqual({
      ok: false,
      errors: [
        { kind: 'nonFinite', field: 'Сумма', value: bad },
        { kind: 'nonFinite', field: 'Курс', value: bad },
      ],
    })
  })

  it('a finite number, null in a nullable field and a field left out pass', () => {
    expect(validateEntity({ Сумма: 0, Курс: null, Кратность: -1.5e300 }, SCHEMA, { missing: 'ignore' })).toEqual({
      ok: true,
    })
  })
})

describe('the write path refuses NaN / ±Infinity (#303)', () => {
  const index: MetadataIndex = {
    schemaNamespace: 'StandardODATA',
    schemas: { Document_X: SCHEMA },
    entitySetToType: { Document_X: 'Document_X' },
  }
  let hit: boolean
  beforeEach(() => {
    hit = false
    const reply = () => {
      hit = true
      return HttpResponse.json({ Ref_Key: key })
    }
    server.use(http.post(/Document_X/, reply), http.patch(/Document_X/, reply), http.put(/Document_X/, reply))
  })

  it('validateOnWrite: a ValidationError carrying nonFinite, before the network', async () => {
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex: index, validateOnWrite: true })
    const err = await client
      .entity('Document_X', key)
      .patch({ Сумма: 0 / 0 })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).issues).toEqual([{ kind: 'nonFinite', field: 'Сумма', value: Number.NaN }])
    expect(hit).toBe(false)
  })

  it('without validateOnWrite or an index: an InvalidArgumentError naming the field, nested ones too', async () => {
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ })
    const err = await client
      .entity('Document_X')
      .create({ Товары: [{ Количество: 1 / 0 }] })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).message).toBe(
      'Cannot write Infinity in field "Количество": JSON has no such number, and it would reach 1С as null',
    )
    expect((err as InvalidArgumentError).argument).toBe('Количество')
    await expect(client.entity('Document_X', key).put({ Курс: -1 / 0 })).rejects.toThrow(InvalidArgumentError)
    expect(hit).toBe(false)
  })

  it('a field the schema does not declare is refused as well', async () => {
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex: index, validateOnWrite: true })
    await expect(client.entity('Document_X', key).patch({ Новое: Number.NaN })).rejects.toThrow(InvalidArgumentError)
    expect(hit).toBe(false)
  })

  it('the replacer: a bare non-finite body, and finite numbers and bigints as before', () => {
    expect(() => JSON.stringify(Number.NaN, bigintToStringReplacer)).toThrow(
      'Cannot write NaN in the write body: JSON has no such number, and it would reach 1С as null',
    )
    expect(JSON.stringify({ a: 1.5, b: 2n, c: [0] }, bigintToStringReplacer)).toBe('{"a":1.5,"b":"2","c":[0]}')
  })
})
