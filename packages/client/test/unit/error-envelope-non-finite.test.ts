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
import { parseV3Collection, parseV3Count, parseV3Single } from '../../src/parser.js'
import { type EntitySchema, ValidationError, validateEntity } from '../../src/validate.js'
import { serializeWriteBody as serialize } from '../../src/write-transform.js'
import { testIndex, withCommonSets } from '../fixtures/schema.js'

const TZ = 'Europe/Moscow'
/** The schema every client and parse of this file reads by — 0.14 reads and writes nothing without one. */
const metadataIndex = testIndex(
  withCommonSets({
    sets: {
      Catalog_X: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Code: 'Edm.String',
        Файл: 'Edm.Stream',
        Файл_Base64Data: 'Edm.Binary',
        Файл_Type: 'Edm.String',
      },
      Document_X: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        DataVersion: 'Edm.String',
        Сумма: 'Edm.Double',
        Курс: 'Edm.Double',
        Кратность: 'Edm.Int64',
        Курсы: 'Collection(Edm.Double)',
        Товары: 'Collection(Document_X_Товары_RowType)',
      },
    },
    complex: { Document_X_Товары_RowType: { Количество: 'Edm.Double' } },
  }),
)
const PARSE = { serverTimezone: TZ, metadataIndex, typeHint: 'Catalog_X' }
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
    expect(thrown(() => parseV3Single(JSON.stringify(ENVELOPE), PARSE)).message).toBe(
      'Expected an entity in the response, got an odata.error envelope (code "6"): Обнаружены лишние сегменты в запросе!',
    )
  })

  it('parseV3Collection refuses it with the same message, ahead of the missing value', () => {
    expect(thrown(() => parseV3Collection(JSON.stringify(ENVELOPE), PARSE)).message).toBe(
      'Expected a "value" array in the collection response, got an odata.error envelope (code "6"): Обнаружены лишние сегменты в запросе!',
    )
    // Even beside a `value` — an error is never read as rows.
    const both = JSON.stringify({ ...ENVELOPE, value: [] })
    expect(() => parseV3Collection(both, PARSE)).toThrow(ParseError)
  })

  it.each([
    [{ 'odata.error': 'плохо' }, ': плохо'],
    [{ 'odata.error': { code: -1, message: 'bare' } }, ' (code "-1"): bare'],
    [{ 'odata.error': {} }, ': Unknown OData error'],
    [{ 'odata.error': [1] }, ': Unknown OData error'],
  ])('tolerates a drifted envelope — %j', (body, tail) => {
    expect(thrown(() => parseV3Single(JSON.stringify(body), PARSE)).message).toBe(
      `Expected an entity in the response, got an odata.error envelope${tail}`,
    )
  })

  it('cuts a long message at 1000 characters', () => {
    const body = JSON.stringify({ 'odata.error': { code: '-1', message: { value: 'Ж'.repeat(5000) } } })
    const msg = thrown(() => parseV3Single(body, PARSE)).message
    expect(msg).toBe(
      `Expected an entity in the response, got an odata.error envelope (code "-1"): ${'Ж'.repeat(1000)}…`,
    )
  })

  it('parseV3Count refuses it with its code and message; a count reads as before', () => {
    expect(() => parseV3Count(JSON.stringify(ENVELOPE))).toThrow(
      'Expected a row count in /$count, got an odata.error envelope (code "6"): Обнаружены лишние сегменты в запросе!',
    )
    expect(parseV3Count(' 42\n')).toBe(42)
  })

  it('a null odata.error is no envelope — as the error mapping of a non-2xx reads it', () => {
    expect(
      parseV3Single(JSON.stringify({ 'odata.error': null, Ref_Key: '00000000-0000-0000-0000-0000000000a1' }), PARSE),
    ).toEqual({
      'odata.error': null,
      Ref_Key: '00000000-0000-0000-0000-0000000000a1',
    })
  })

  it('an entity without the key reads as before', () => {
    expect(
      parseV3Single(JSON.stringify({ 'odata.metadata': 'm', Ref_Key: '00000000-0000-0000-0000-0000000000a1' }), PARSE),
    ).toEqual({
      Ref_Key: '00000000-0000-0000-0000-0000000000a1',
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
  const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex })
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

describe('writes whose reply is not read, over a 200 odata.error (#301)', () => {
  const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex })

  it('post(), unpost(), delete(), writeStream() and a write function reject', async () => {
    const reply = () => HttpResponse.json(ENVELOPE, { status: 200 })
    server.use(http.post(/Document_X/, reply), http.delete(/Catalog_X/, reply), http.patch(/Catalog_X/, reply))
    await expect(client.document('Document_X', key).post()).rejects.toThrow(
      'Expected a successful Post(), got an odata.error envelope (code "6"): Обнаружены лишние сегменты в запросе!',
    )
    await expect(client.document('Document_X', key).unpost()).rejects.toThrow(/Expected a successful Unpost\(\)/)
    await expect(client.entity('Catalog_X', key).delete()).rejects.toThrow(/Expected a successful delete/)
    await expect(
      client.entity('Catalog_X', key).writeStream('Файл', { contentType: 'text/plain', base64Data: 'eA==' }),
    ).rejects.toThrow(/Expected a successful writeStream\(\)/)
    const functions = client.functions as Record<string, Record<string, (a: unknown) => Promise<unknown>>>
    await expect(functions.Document_X?.Post?.({ ref: key })).rejects.toThrow(ParseError)
  })

  it('an empty body, a non-JSON one and a JSON one without the envelope pass as before', async () => {
    let body = ''
    server.use(http.post(/Document_X/, () => new HttpResponse(body, { status: 200 })))
    await expect(client.document('Document_X', key).post()).resolves.toBeUndefined()
    body = 'OK'
    await expect(client.document('Document_X', key).post()).resolves.toBeUndefined()
    body = '{"value":[]}'
    await expect(client.document('Document_X', key).post()).resolves.toBeUndefined()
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

  it('a Number object holding one is an issue too — JSON.stringify unwraps it', () => {
    expect(validateEntity({ Сумма: Object(Number.NaN) }, SCHEMA, { missing: 'ignore' })).toEqual({
      ok: false,
      errors: [{ kind: 'nonFinite', field: 'Сумма', value: Number.NaN }],
    })
  })

  it('a finite number, null in a nullable field and a field left out pass', () => {
    expect(validateEntity({ Сумма: 0, Курс: null, Кратность: -1.5e300 }, SCHEMA, { missing: 'ignore' })).toEqual({
      ok: true,
    })
  })
})

describe('the write path refuses NaN / ±Infinity (#303)', () => {
  const index = metadataIndex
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

  it('without validateOnWrite: an InvalidArgumentError naming the path, nested ones too', async () => {
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex })
    const err = await client
      .entity('Document_X')
      .create({ Товары: [{ Количество: 1 }, { Количество: 1 / 0 }] })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    // The field's type refuses it first (#368): an Edm.Double takes a finite number.
    expect((err as InvalidArgumentError).message).toBe(
      'Cannot write field "Товары[1].Количество": Edm.Double takes a finite number or a decimal string, got number Infinity',
    )
    expect((err as InvalidArgumentError).argument).toBe('Товары[1].Количество')
    await expect(client.entity('Document_X', key).patch({ Курсы: [1, Number.NaN] })).rejects.toThrow('field "Курсы[1]"')
    await expect(client.entity('Document_X', key).patch({ Сумма: Object(Number.POSITIVE_INFINITY) })).rejects.toThrow(
      InvalidArgumentError,
    )
    await expect(client.entity('Document_X', key).put({ Курс: -1 / 0 })).rejects.toThrow(InvalidArgumentError)
    expect(hit).toBe(false)
  })

  it('a field the schema does not declare is refused as well', async () => {
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex: index, validateOnWrite: true })
    await expect(client.entity('Document_X', key).patch({ Новое: Number.NaN })).rejects.toThrow(InvalidArgumentError)
    expect(hit).toBe(false)
  })

  it('expectVersion: refused before the DataVersion read', async () => {
    let reads = 0
    server.use(
      http.get(/Document_X/, () => {
        reads++
        return HttpResponse.json({ Ref_Key: key, DataVersion: 'v1' })
      }),
    )
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex })
    await expect(
      client.entity('Document_X', key).patch({ Сумма: Number.NaN }, { expectVersion: 'v1' }),
    ).rejects.toThrow(InvalidArgumentError)
    await expect(client.entity('Document_X', key).put({ Сумма: Number.NaN }, { expectVersion: 'v1' })).rejects.toThrow(
      InvalidArgumentError,
    )
    expect(reads).toBe(0)
    expect(hit).toBe(false)
  })

  it('what a toJSON returns is checked, with its full path, and before the expectVersion read', async () => {
    let reads = 0
    server.use(
      http.get(/Document_X/, () => {
        reads++
        return HttpResponse.json({ Ref_Key: key, DataVersion: 'v1' })
      }),
    )
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex })
    await expect(
      client.entity('Document_X', key).patch({ Сумма: Number.NaN, toJSON: () => ({ Сумма: 0 }) }),
    ).resolves.toBeDefined()
    expect(hit).toBe(true)
    hit = false
    const err = await client
      .entity('Document_X', key)
      .patch({ Товары: [{}, { toJSON: () => ({ Количество: Number.NaN }) }] }, { expectVersion: 'v1' })
      .catch((e: unknown) => e)
    expect((err as InvalidArgumentError).argument).toBe('Товары[1].Количество')
    expect(reads).toBe(0)
    expect(hit).toBe(false)
  })

  it('the body is read once, as JSON.stringify reads it — a getter, an own `entries`, a storage’s extra field', async () => {
    let reads = 0
    const body = {
      get Сумма() {
        reads++
        return reads === 1 ? 5 : Number.NaN
      },
    }
    const client = new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex })
    let sent: unknown
    server.use(
      http.patch(/Document_X/, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: key })
      }),
    )
    await client.entity('Document_X', key).patch(body)
    expect(sent).toEqual({ Сумма: 5 })
    const rows = Object.assign([{ Количество: 1 }], { entries: null })
    await client.entity('Document_X', key).patch({ Товары: rows })
    expect(sent).toEqual({ Товары: [{ Количество: 1 }] })
    const withStorage = new ODataV3Client({
      baseUrl,
      auth,
      serverTimezone: TZ,
      metadataIndex: {
        schemaNamespace: 'StandardODATA',
        schemas: {
          Document_X: {
            properties: {
              // The reply returns the entity's Ref_Key: a field of its schema, as it is of every 1С entity.
              Ref_Key: { type: 'Edm.Guid', nullable: false },
              Файл_Base64Data: { type: 'Edm.Binary', nullable: true },
              Файл_Type: { type: 'Edm.String', nullable: true },
            },
            valueStorages: ['Файл'],
          },
        },
        entitySetToType: { Document_X: 'Document_X' },
      },
    })
    await withStorage
      .entity('Document_X', key)
      .patch({ Файл: { contentType: 'text/plain', base64Data: 'eA==', Прогресс: Number.NaN } } as never)
    expect(sent).toEqual({ Файл_Base64Data: 'eA==', Файл_Type: 'text/plain' })
  })

  it('serializeWriteBody: a bare non-finite body, Number objects by what JSON writes, finite values as before', () => {
    const schema: EntitySchema = {
      properties: {
        a: { type: 'Edm.Double', nullable: true },
        b: { type: 'Edm.Int64', nullable: true },
        c: { type: 'Collection(Edm.Double)', nullable: true },
        d: { type: 'Edm.Double', nullable: true },
      },
    }
    const serializeWriteBody = (body: unknown) => serialize(body, schema, metadataIndex)
    expect(() => serializeWriteBody(Number.NaN)).toThrow(
      'Cannot write NaN in the write body: JSON has no such number, and it would reach 1С as null',
    )
    expect(() => serializeWriteBody({ a: Object(Number.NaN) })).toThrow(InvalidArgumentError)
    class Tricky extends Number {
      override valueOf(): number {
        return Number.POSITIVE_INFINITY
      }
    }
    expect(() => serializeWriteBody({ a: new Tricky(1) })).toThrow('field "a"')
    expect(serializeWriteBody({ a: 1.5, b: 2n, c: [0], d: Object(3) })).toBe('{"a":1.5,"b":"2","c":[0],"d":3}')
  })
})
