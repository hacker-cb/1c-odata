// 0.14 (#367): the schema is required — no client without an index, no type guessed from a value or a name, a
// path the index does not hold refused before any request, a nested value without its schema a ParseError, a write
// field outside the schema refused by its path.
import {
  BasicAuth,
  buildMetadataIndex,
  InvalidArgumentError,
  MetadataError,
  ODataV3Client,
  ParseError,
  parseMetadataIndex,
} from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseV3Collection, parseV3Single } from '../../src/parser.js'
import { requirePathSchema } from '../../src/query/schema-check.js'
import { TEST_BASE_URL, testClient, testEdmx, testIndex, withCommonSets } from '../fixtures/schema.js'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const TZ = 'Europe/Moscow'
/** A stored index as JSON, damaged in place by a test. */
// biome-ignore lint/suspicious/noExplicitAny: a JSON value written through by path
type Stored = Record<string, any>
const G = '1b949f04-b71e-11ec-abb9-00155df1a804'

const spec = withCommonSets({
  sets: {
    Document_Y: {
      properties: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Date: 'Edm.DateTime',
        Комментарий: 'Edm.String',
        Идентификатор: 'Edm.Guid',
        Контрагент_Key: 'Edm.Guid',
        Основание: 'Edm.String',
        Основание_Type: 'Edm.String',
        Строка_Key: 'Edm.String',
        Товары: 'Collection(Document_Y_Товары_RowType)',
        Описание: 'TypeDescription',
      },
      navigation: { Контрагент: 'Catalog_X' },
    },
    AccumulationRegister_R: { Recorder: 'Edm.String', Recorder_Type: 'Edm.String' },
  },
  entities: { AccumulationRegister_R_Balance: { Сумма: 'Edm.Double' } },
  complex: {
    Document_Y_Товары_RowType: { LineNumber: 'Edm.Int64', Цена: 'Edm.Double', Период: 'Edm.DateTime' },
    TypeDescription: { Types: 'Collection(Edm.String)' },
  },
  functions: { AccumulationRegister_R: { Balance: 'AccumulationRegister_R_Balance' } },
})
const index = testIndex(spec)
const opts = { serverTimezone: TZ, metadataIndex: index, typeHint: 'Document_Y' }
const client = () => testClient(spec)

/** The error `fn` throws synchronously — `undefined` for none. */
function thrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (e) {
    return e
  }
  return undefined
}

/** The error `fn` throws (synchronously or by rejecting). */
async function caught(fn: () => unknown): Promise<unknown> {
  try {
    await fn()
  } catch (e) {
    return e
  }
  throw new Error('expected a throw')
}

describe('the client requires an index', () => {
  it('refuses a client built without metadataIndex', () => {
    const build = () =>
      new ODataV3Client({
        baseUrl: TEST_BASE_URL,
        auth: BasicAuth({ username: 'u', password: 'p' }),
        serverTimezone: TZ,
      } as never)
    expect(build).toThrow(InvalidArgumentError)
    expect(build).toThrow(/metadataIndex is required/)
    try {
      build()
    } catch (e) {
      expect((e as InvalidArgumentError).argument).toBe('opts.metadataIndex')
    }
  })

  it('takes the shape from the client options only', () => {
    const c = testClient(spec, { shape: { int64Mode: 'bigint' } })
    expect(c.shape).toEqual({ int64Mode: 'bigint' })
    expect(testClient(spec).shape).toBeUndefined()
  })
})

describe('requirePathSchema — the one check before a request', () => {
  it('resolves a set and a virtual table', () => {
    expect(requirePathSchema(index, 'Document_Y').typeName).toBe('Document_Y')
    expect(
      requirePathSchema(index, "AccumulationRegister_R/Balance(Period=datetime'2026-01-01T00:00:00')").typeName,
    ).toBe('AccumulationRegister_R_Balance')
  })

  it.each([['Catalog_Нет'], ['AccumulationRegister_R/Turnovers()'], ['constructor'], ['Document_Y/Товары']])(
    'refuses %s with InvalidArgumentError (argument entitySet)',
    (path) => {
      const e = thrown(() => requirePathSchema(index, path))
      expect(e).toBeInstanceOf(InvalidArgumentError)
      expect((e as InvalidArgumentError).argument).toBe('entitySet')
      expect((e as Error).message).toContain(JSON.stringify(path))
    },
  )

  // `onUnhandledRequest: 'error'` — none of these reaches the network.
  it.each([
    ['query().get()', () => client().query('Catalog_Нет').get()],
    ['query().count()', () => client().query('Catalog_Нет').count()],
    [
      'query().filter()',
      () =>
        client()
          .query<{ A: string }>('Catalog_Нет')
          .filter((f) => f.A.eq('x')),
    ],
    ['entity().get()', () => client().entity('Catalog_Нет', G).get()],
    ['entity().create()', () => client().entity('Catalog_Нет').create({})],
    ['entity().patch()', () => client().entity('Catalog_Нет', G).patch({})],
    ['entity().delete()', () => client().entity('Catalog_Нет', G).delete()],
    ['entity().readStream()', () => client().entity('Catalog_Нет', G).readStream('Файл')],
    ['document().post()', () => client().document('Document_Нет', G).post()],
    [
      'functions read',
      () =>
        (
          client().functions as never as Record<string, Record<string, () => unknown>>
        ).AccumulationRegister_R?.Turnovers?.(),
    ],
    ['register().balance()', () => client().register('AccumulationRegister_Нет').balance()],
  ])('%s of a path outside the schema sends no request', async (_, call) => {
    const e = await caught(call)
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('entitySet')
  })
})

describe('reading by the schema alone', () => {
  it('leaves a date-like string outside the schema as it came', () => {
    const r = parseV3Single<Record<string, unknown>>(
      JSON.stringify({ Комментарий: '2026-01-01T00:00:00', Новое: '2026-01-01T00:00:00', Date: '2026-01-01T00:00:00' }),
      opts,
    )
    expect(r.Комментарий).toBe('2026-01-01T00:00:00')
    expect(r.Новое).toBe('2026-01-01T00:00:00')
    expect(r.Date).toBeInstanceOf(Date)
  })

  it('reads a collection of primitives by its item type', () => {
    const r = parseV3Single<{ Описание: { Types: string[] } }>(
      JSON.stringify({ Описание: { Types: ['Edm.String', '2026-01-01T00:00:00'] } }),
      opts,
    )
    expect(r.Описание.Types).toEqual(['Edm.String', '2026-01-01T00:00:00'])
  })

  it('reads a tabular part, an expanded navigation and a composite entity by their schemas', () => {
    const r = parseV3Single<Record<string, unknown>>(
      JSON.stringify({
        Товары: [{ LineNumber: '1', Период: '0001-01-01T00:00:00' }],
        Контрагент: { Ref_Key: G, Code: '1' },
        Основание_Type: 'StandardODATA.Document_X',
        Основание_Expanded: { Ref_Key: G, Date: '2026-01-01T00:00:00' },
      }),
      opts,
    )
    expect(r.Товары).toEqual([{ LineNumber: 1, Период: null }])
    expect(r.Контрагент).toEqual({ Ref_Key: G, Code: '1' })
    expect((r.Основание_Expanded as { Date: unknown }).Date).toBeInstanceOf(Date)
  })

  it.each([
    [
      'an object in an Edm.* field',
      { Комментарий: { a: 1 } },
      /Field value\[0\]\.Комментарий: expected a value of Edm.String, got an object/,
    ],
    [
      'a non-array in a collection',
      { Товары: { LineNumber: '1' } },
      /Field value\[0\]\.Товары: expected a value of Collection\(/,
    ],
    [
      'an array inside a collection row',
      { Товары: [[1]] },
      /Field value\[0\]\.Товары\[0\]: expected a value of StandardODATA\.Document_Y_Товары_RowType, got an array/,
    ],
    [
      'an array in a complex field',
      { Описание: [] },
      /Field value\[0\]\.Описание: expected a value of StandardODATA\.TypeDescription, got an array/,
    ],
    [
      'a scalar for an expanded navigation',
      { Контрагент: 'x' },
      /Field value\[0\]\.Контрагент: expected a value of Catalog_X/,
    ],
    [
      'a composite entity with no type named',
      { Основание_Expanded: { Ref_Key: G } },
      /Field value\[0\]\.Основание_Expanded: the row names no entity type for it in Основание_Type/,
    ],
    [
      'a composite entity of StandardODATA.Undefined',
      { Основание_Type: 'StandardODATA.Undefined', Основание_Expanded: { Ref_Key: G } },
      /Field value\[0\]\.Основание_Expanded: no schema for its type StandardODATA\.Undefined/,
    ],
    [
      'a composite entity of a type outside the index',
      { Основание_Type: 'StandardODATA.Catalog_Новый', Основание_Expanded: { Ref_Key: G } },
      /no schema for its type StandardODATA\.Catalog_Новый/,
    ],
  ])('is a ParseError naming the field and the type for %s', (_, row, message) => {
    const e = thrown(() => parseV3Collection(JSON.stringify({ value: [row] }), opts))
    expect(e).toBeInstanceOf(ParseError)
    expect((e as Error).message).toMatch(message)
  })

  it('names the row of a collection reply in the path', () => {
    expect(() => parseV3Collection(JSON.stringify({ value: [{}, { Товары: [{ Период: 5 }] }] }), opts)).toThrow(
      /Edm\.DateTime field value\[1\]\.Товары\[0\]\.Период/,
    )
  })

  it('a null composite entity, navigation or collection is null', () => {
    const r = parseV3Single<Record<string, unknown>>(
      JSON.stringify({ Основание_Expanded: null, Контрагент: null, Товары: null }),
      opts,
    )
    expect(r).toEqual({ Основание_Expanded: null, Контрагент: null, Товары: null })
  })

  it('refuses a reply typed by a hint the index does not hold', () => {
    expect(() => parseV3Single('{}', { ...opts, typeHint: 'Catalog_Нет' })).toThrow(
      /The reply: no schema for its type Catalog_Нет/,
    )
  })
})

describe('writing by the schema alone', () => {
  const writes = (body: Record<string, unknown>) =>
    client()
      .entity('Document_Y')
      .create(body as never)

  it.each([
    ['a name the base does not have', { Новое: 1 }, 'Новое', /not a field of the entity in the schema/],
    ['a Date in a field outside the schema', { Новое: new Date() }, 'Новое', /not a field of the entity/],
    ['an expanded navigation', { Контрагент: { Ref_Key: G } }, 'Контрагент', /a navigation an \$expand brought/],
    ['a composite entity', { Основание_Expanded: { Ref_Key: G } }, 'Основание_Expanded', /composite reference/],
    ['a protocol annotation', { 'odata.metadata': 'x' }, 'odata.metadata', /protocol annotation/],
    [
      'an annotation key',
      { 'Контрагент@navigationLinkUrl': 'x' },
      'Контрагент@navigationLinkUrl',
      /protocol annotation/,
    ],
    ['an unknown field of a tabular row', { Товары: [{ LineNumber: 1 }, { Нет: 1 }] }, 'Товары[1].Нет', /not a field/],
    ['an unknown field of a complex value', { Описание: { Нет: 1 } }, 'Описание.Нет', /not a field/],
    [
      'an object in an Edm.* field',
      { Комментарий: { a: 1 } },
      'Комментарий',
      /expected a value of Edm\.String, got an object/,
    ],
    ['a scalar for a tabular part', { Товары: 1 }, 'Товары', /expected a value of Collection\(/],
    ['an array for a complex value', { Описание: [] }, 'Описание', /got an array/],
  ])('refuses %s by its path before any request', async (_, body, at, message) => {
    const e = await caught(() => writes(body))
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe(at)
    expect((e as Error).message).toMatch(message)
  })

  it('writes a String or Boolean object in an Edm.* field as the scalar it holds', async () => {
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Catalog_X`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await client()
      .entity('Catalog_X')
      .create({ Code: new String('1'), DeletionMark: new Boolean(true) } as never)
    expect(sent).toEqual({ Code: '1', DeletionMark: true })
  })

  it('writes the fields the schema declares — a Date by its type, a field left undefined left out', async () => {
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Document_Y`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await writes({
      Date: new Date('2026-01-01T00:00:00+03:00'),
      Новое: undefined,
      Товары: [{ LineNumber: 1, Период: null }],
      Описание: { Types: ['Edm.String'] },
    })
    expect(sent).toEqual({
      Date: '2026-01-01T00:00:00',
      Товары: [{ LineNumber: 1, Период: '0001-01-01T00:00:00' }],
      Описание: { Types: ['Edm.String'] },
    })
  })
})

describe('the filter types a field by the schema alone', () => {
  type Filter = Parameters<ReturnType<ReturnType<typeof client>['query']>['filter']>[0]
  const filterOf = (fn: (f: Record<string, { eq: (v: unknown) => unknown }>) => unknown) =>
    (
      client()
        .query('Document_Y')
        .filter(fn as unknown as Filter) as unknown as { state: { filter: { _expr: string } } }
    ).state.filter._expr

  it('writes guid literal for an Edm.Guid field, whatever its name', () => {
    expect(filterOf((f) => f.Идентификатор?.eq(G))).toBe(`Идентификатор eq guid'${G}'`)
    expect(filterOf((f) => f.Контрагент_Key?.eq(G))).toBe(`Контрагент_Key eq guid'${G}'`)
  })

  it('reads no GUID off a *_Key name the schema types otherwise', () => {
    expect(filterOf((f) => f.Строка_Key?.eq(G))).toBe(`Строка_Key eq '${G}'`)
  })

  it('types a path by the schema its segments lead to', () => {
    expect(filterOf((f) => f['Контрагент/Ref_Key']?.eq(G))).toBe(`Контрагент/Ref_Key eq guid'${G}'`)
    expect(filterOf((f) => f['Контрагент/Code']?.eq('1'))).toBe(`Контрагент/Code eq '1'`)
  })
})

describe('the index holds the schema alone', () => {
  const xml = testEdmx(spec)

  it('buildMetadataIndex builds no shape and refuses the removed option', () => {
    expect(buildMetadataIndex(xml)).not.toHaveProperty('shape')
    const call = buildMetadataIndex as unknown as (x: string, o: unknown) => unknown
    expect(() => call(xml, { shape: { int64Mode: 'bigint' } })).toThrow(InvalidArgumentError)
    expect(() => call(xml, { shape: { int64Mode: 'bigint' } })).toThrow(/ClientOptions\.shape/)
    expect(() => call(xml, { filter: [] })).toThrow(/filter was removed/)
  })

  it('parseMetadataIndex refuses a stored index carrying shape (0.13)', () => {
    const stored = { ...JSON.parse(JSON.stringify(index)), shape: { int64Mode: 'number', dateMode: 'date' } }
    expect(() => parseMetadataIndex(stored)).toThrow(MetadataError)
    expect(() => parseMetadataIndex(stored)).toThrow(/\$\.shape: the index holds no data shape since 0\.14/)
  })

  it.each([[-1], [1.5], [Number.NaN], ['10']])('parseMetadataIndex refuses maxLength %s', (maxLength) => {
    const stored = JSON.parse(JSON.stringify(index))
    stored.schemas.Catalog_X.properties.Code.maxLength = maxLength
    expect(() => parseMetadataIndex(stored)).toThrow(
      /\$\.schemas\.Catalog_X\.properties\.Code\.maxLength: expected a non-negative integer/,
    )
  })

  it('parseMetadataIndex takes a non-negative integer maxLength', () => {
    const stored = JSON.parse(JSON.stringify(index))
    stored.schemas.Catalog_X.properties.Code.maxLength = 0
    expect(parseMetadataIndex(stored).schemas.Catalog_X?.properties.Code?.maxLength).toBe(0)
  })

  it.each([
    [
      'a property typed by a type outside schemas',
      (s: Stored) => {
        s.schemas.Document_Y.properties.Товары.type = 'Collection(StandardODATA.Нет)'
      },
      /schemas\.Document_Y\.properties\.Товары\.type: type "Collection\(StandardODATA\.Нет\)" is not in \$\.schemas/,
    ],
    [
      'a property typed in another namespace',
      (s: Stored) => {
        s.schemas.Document_Y.properties.Описание.type = 'Other.TypeDescription'
      },
      /properties\.Описание\.type/,
    ],
    [
      'a navigation to a type outside schemas',
      (s: Stored) => {
        s.schemas.Document_Y.navigation.Контрагент.type = 'Catalog_Нет'
      },
      /schemas\.Document_Y\.navigation\.Контрагент\.type: type "Catalog_Нет"/,
    ],
    [
      'a virtual table of a type outside schemas',
      (s: Stored) => {
        s.functions.AccumulationRegister_R.Balance.type = 'Нет'
      },
      /functions\.AccumulationRegister_R\.Balance\.type: type "Нет"/,
    ],
  ])('parseMetadataIndex refuses %s', (_, damage, message) => {
    const stored = JSON.parse(JSON.stringify(index))
    damage(stored)
    expect(() => parseMetadataIndex(stored)).toThrow(MetadataError)
    expect(() => parseMetadataIndex(stored)).toThrow(message)
  })

  it('buildMetadataIndex refuses an EDMX with a property typed by an undeclared type', () => {
    const broken = testEdmx({ sets: { Catalog_A: { Строки: 'Collection(Catalog_A_RowType)' } } })
    expect(() => buildMetadataIndex(broken)).toThrow(MetadataError)
    expect(() => buildMetadataIndex(broken)).toThrow(/schemas\.Catalog_A\.properties\.Строки\.type/)
  })
})
