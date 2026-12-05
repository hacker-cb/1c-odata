// 0.14 (#367): the schema is required — no client without an index, no type guessed from a value or a name, a
// path the index does not hold refused before any request, a nested value without its schema a ParseError, a write
// field outside the schema refused by its path.
import {
  BasicAuth,
  buildMetadataIndex,
  InvalidArgumentError,
  MetadataError,
  ODataV3Client,
  OneCDateTime,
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
  it('reads a date-like string by its declared type only; a field outside the schema is a SchemaGapError (#370)', () => {
    const r = parseV3Single<Record<string, unknown>>(
      JSON.stringify({ Комментарий: '2026-01-01T00:00:00', Date: '2026-01-01T00:00:00' }),
      opts,
    )
    expect(r.Комментарий).toBe('2026-01-01T00:00:00')
    expect(OneCDateTime.isOneCDateTime(r.Date)).toBe(true)
    expect(String(r.Date)).toBe('2026-01-01T00:00:00')
    expect(() => parseV3Single(JSON.stringify({ Новое: '2026-01-01T00:00:00' }), opts)).toThrow(
      expect.objectContaining({ name: 'ParseError', fields: ['Новое'] }),
    )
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
    expect(OneCDateTime.isOneCDateTime((r.Основание_Expanded as { Date: unknown }).Date)).toBe(true)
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
      /Edm\.String takes a string, got an object/,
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
      // Edm.Int64 goes as its decimal string.
      Товары: [{ LineNumber: '1', Период: '0001-01-01T00:00:00' }],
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

  it('buildMetadataIndex leaves out a property typed by an undeclared type, the rest of the base readable', () => {
    const built = buildMetadataIndex(
      testEdmx({
        sets: { Catalog_A: { Код: 'Edm.String', Строки: 'Collection(Catalog_A_RowType)', Чужой: 'Other.T' } },
      }),
    )
    expect(Object.keys(built.schemas.Catalog_A?.properties ?? {})).toEqual(['Код'])
    expect(parseMetadataIndex(JSON.parse(JSON.stringify(built)))).toBeTruthy()
  })
})

describe('review r-a18f021a — the edges of the required schema', () => {
  const enumSpec = withCommonSets({
    sets: {
      Catalog_E: {
        properties: {
          Ref_Key: 'Edm.Guid',
          Состояние: 'Состояния',
          Параметры: 'Параметры',
          Даты: 'Collection(Edm.DateTime)',
          Владелец_Key: 'Edm.Guid',
        },
        navigation: { Владелец: 'Catalog_X' },
      },
    },
    complex: { Параметры: { Идентификатор: 'Edm.Guid' } },
  })
  // An EnumType the test spec cannot declare: added to the EDMX text by hand.
  const enumXml = testEdmx(enumSpec).replace(
    '<EntityType Name="Catalog_E">',
    '<EnumType Name="Состояния" UnderlyingType="Edm.Int32"><Member Name="Открыт"/><Member Name="Закрыт"/></EnumType><EntityType Name="Catalog_E">',
  )
  const enumIndex = buildMetadataIndex(enumXml)
  const enumClient = () => testClient({}, { metadataIndex: enumIndex })

  it('the constructor refuses an index carrying shape (0.13) and one without its lookup tables', () => {
    const base = { baseUrl: TEST_BASE_URL, auth: BasicAuth({ username: 'u', password: 'p' }), serverTimezone: TZ }
    const withShape = { ...index, shape: { int64Mode: 'bigint' } } as never
    const e = thrown(() => new ODataV3Client({ ...base, metadataIndex: withShape }))
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('opts.metadataIndex.shape')
    for (const broken of [{ schemas: {} }, { ...index, schemas: null }, { ...index, entitySetToType: undefined }]) {
      const err = thrown(() => new ODataV3Client({ ...base, metadataIndex: broken as never }))
      expect((err as InvalidArgumentError).argument).toBe('opts.metadataIndex')
    }
  })

  it('an index stored with an undefined shape key loads', () => {
    expect(() => parseMetadataIndex({ ...JSON.parse(JSON.stringify(index)), shape: undefined })).not.toThrow()
  })

  it('a maxLength past 2^53 that the builder kept loads back', () => {
    const stored = JSON.parse(JSON.stringify(index))
    stored.schemas.Catalog_X.properties.Code.maxLength = 2 ** 53
    expect(() => parseMetadataIndex(stored)).not.toThrow()
  })

  it('parseMetadataIndex refuses a virtual table of a set the index does not list', () => {
    const stored = JSON.parse(JSON.stringify(index))
    delete stored.entitySetToType.AccumulationRegister_R
    expect(() => parseMetadataIndex(stored)).toThrow(
      /\$\.functions\.AccumulationRegister_R: set "AccumulationRegister_R" is not in \$\.entitySetToType/,
    )
  })

  it('an enumeration-typed property loads, reads and writes as the scalar it is', async () => {
    expect(enumIndex.enums?.Состояния).toBeDefined()
    expect(() => parseMetadataIndex(JSON.parse(JSON.stringify(enumIndex)))).not.toThrow()
    const r = parseV3Single<Record<string, unknown>>(JSON.stringify({ Состояние: 'Открыт' }), {
      serverTimezone: TZ,
      metadataIndex: enumIndex,
      typeHint: 'Catalog_E',
    })
    expect(r.Состояние).toBe('Открыт')
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Catalog_E`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await enumClient()
      .entity('Catalog_E')
      .create({ Состояние: 'Закрыт' } as never)
    expect(sent).toEqual({ Состояние: 'Закрыт' })
  })

  it('writes a reference as <navigation>@odata.bind (docs 17.4.13.1.3), and refuses one of no navigation', async () => {
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Catalog_E`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    const bind = { 'Владелец@odata.bind': `Catalog_X(guid'${G}')` }
    await enumClient()
      .entity('Catalog_E')
      .create(bind as never)
    expect(sent).toEqual(bind)
    const e = await caught(() =>
      enumClient()
        .entity('Catalog_E')
        .create({ 'Нет@odata.bind': 'x' } as never),
    )
    expect((e as InvalidArgumentError).argument).toBe('Нет@odata.bind')
    const notString = await caught(() =>
      enumClient()
        .entity('Catalog_E')
        .create({ 'Владелец@odata.bind': {} } as never),
    )
    expect((notString as InvalidArgumentError).argument).toBe('Владелец@odata.bind')
  })

  it('writes a Collection(Edm.DateTime) item by item, as it reads one', async () => {
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Catalog_E`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await enumClient()
      .entity('Catalog_E')
      .create({ Даты: [new Date('2026-01-01T00:00:00+03:00'), null] } as never)
    expect(sent).toEqual({ Даты: ['2026-01-01T00:00:00', '0001-01-01T00:00:00'] })
  })

  it('refuses an array in place of a tabular row, whatever the date shape', async () => {
    const e = await caught(() =>
      client()
        .entity('Document_Y')
        .create({ Товары: [[]] } as never),
    )
    expect((e as InvalidArgumentError).argument).toBe('Товары[0]')
  })

  it('writes a body serializing itself (toJSON on its prototype) as it serializes, checked', async () => {
    class Body {
      #code = 'A'
      toJSON() {
        return { Code: this.#code }
      }
    }
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Catalog_X`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await client()
      .entity('Catalog_X')
      .create(new Body() as never)
    expect(sent).toEqual({ Code: 'A' })
  })

  it('reads a Number subclass valueOf once', async () => {
    let calls = 0
    class Once extends Number {
      override valueOf() {
        calls++
        return calls === 1 ? 5 : Number.NaN
      }
    }
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Document_Y`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await client()
      .entity('Document_Y')
      .create({ Товары: [{ Цена: new Once(0) }] } as never)
    expect(sent).toEqual({ Товары: [{ Цена: 5 }] })
    expect(calls).toBe(1)
  })

  it('types a path through a complex property in the filter', () => {
    const expr = (
      enumClient()
        .query('Catalog_E')
        .filter(
          (f: Record<string, { eq: (v: unknown) => unknown }>) => f['Параметры/Идентификатор']?.eq(G) as never,
        ) as unknown as {
        state: { filter: { _expr: string } }
      }
    ).state.filter._expr
    expect(expr).toBe(`Параметры/Идентификатор eq guid'${G}'`)
  })

  it('reads a null item of a collection navigation as null', () => {
    const stored = JSON.parse(JSON.stringify(index))
    stored.schemas.Document_Y.navigation.Контрагент.collection = true
    const r = parseV3Single<Record<string, unknown>>(JSON.stringify({ Контрагент: [null, { Code: '1' }] }), {
      ...opts,
      metadataIndex: parseMetadataIndex(stored),
    })
    expect(r.Контрагент).toEqual([null, { Code: '1' }])
  })

  it('raw() of a set outside the schema sends no request', async () => {
    const e = await caught(() => client().query('Catalog_Нет').raw())
    expect((e as InvalidArgumentError).argument).toBe('entitySet')
  })

  it('writeStream refuses a name that is no storage before the expectVersion read', async () => {
    const e = await caught(() =>
      client()
        .entity('Catalog_X', G)
        .writeStream('Нет', { contentType: 'text/plain', base64Data: '' }, { expectVersion: 'v1' }),
    )
    expect((e as InvalidArgumentError).argument).toBe('prop')
  })

  it('refuses a path that is no string with InvalidArgumentError, not a TypeError', () => {
    const e = thrown(() => requirePathSchema(index, 1n as never))
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as Error).message).toMatch(/^A bigint is not in the schema/)
  })

  it('validateOnWrite: a PUT setting a reference by <navigation>@odata.bind meets a non-nullable <navigation>_Key', async () => {
    const spec2 = withCommonSets({
      sets: {
        Catalog_B: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            Владелец_Key: { type: 'Edm.Guid', nullable: false },
          },
          navigation: { Владелец: 'Catalog_X' },
        },
      },
    })
    server.use(http.put(/Catalog_B/, () => HttpResponse.json({ Ref_Key: G })))
    const c = testClient(spec2, { validateOnWrite: true })
    await expect(
      c.entity('Catalog_B', G).put({ Ref_Key: G, 'Владелец@odata.bind': `Catalog_X(guid'${G}')` } as never),
    ).resolves.toBeTruthy()
    const e = await caught(() => c.entity('Catalog_B', G).put({ Ref_Key: G, 'Владелец@odata.bind': '' } as never))
    expect(e).toBeTruthy()
  })

  it('refuses a scalar for a collection of enumerations', async () => {
    const xml = testEdmx(
      withCommonSets({ sets: { Catalog_C: { Ref_Key: 'Edm.Guid', Состояния: 'Collection(Состояния)' } } }),
    ).replace(
      '<EntityType Name="Catalog_C">',
      '<EnumType Name="Состояния" UnderlyingType="Edm.Int32"><Member Name="Открыт"/></EnumType><EntityType Name="Catalog_C">',
    )
    const c = testClient({}, { metadataIndex: buildMetadataIndex(xml) })
    const e = await caught(() => c.entity('Catalog_C').create({ Состояния: 'Открыт' } as never))
    expect((e as InvalidArgumentError).argument).toBe('Состояния')
  })

  it('keeps a property typed by a bare local name of a declared type', () => {
    const xml = testEdmx({
      sets: { Catalog_D: { Ref_Key: 'Edm.Guid' } },
      complex: { Строка: { Код: 'Edm.String' } },
    }).replace(
      '<Property Name="Ref_Key"',
      '<Property Name="Строки" Type="Collection(Строка)" Nullable="true"/><Property Name="Ref_Key"',
    )
    const built = buildMetadataIndex(xml)
    expect(built.schemas.Catalog_D?.properties.Строки?.type).toBe('Collection(Строка)')
    expect(() => parseMetadataIndex(JSON.parse(JSON.stringify(built)))).not.toThrow()
  })

  it('writeStream takes a storage by its two fields, valueStorages absent, and refuses one missing a half', async () => {
    const stored = testIndex(
      withCommonSets({
        sets: {
          Catalog_F: {
            Ref_Key: 'Edm.Guid',
            Файл: 'Edm.Stream',
            Файл_Base64Data: 'Edm.Binary',
            Файл_Type: 'Edm.String',
            Половина: 'Edm.Stream',
            Половина_Base64Data: 'Edm.Binary',
          },
        },
      }),
    )
    delete stored.schemas.Catalog_F?.valueStorages
    server.use(http.patch(/Catalog_F/, () => new HttpResponse(null, { status: 204 })))
    const c = testClient({}, { metadataIndex: stored })
    await expect(
      c.entity('Catalog_F', G).writeStream('Файл', { contentType: 'text/plain', base64Data: 'QQ==' }),
    ).resolves.toBeUndefined()
    const e = await caught(() =>
      c
        .entity('Catalog_F', G)
        .writeStream('Половина', { contentType: 'text/plain', base64Data: '' }, { expectVersion: 'v1' }),
    )
    expect((e as InvalidArgumentError).argument).toBe('prop')
  })

  it('refuses a write to a virtual table before any request', async () => {
    const e = await caught(() =>
      client()
        .entity('AccumulationRegister_R/Balance()')
        .create({} as never),
    )
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as Error).message).toMatch(/virtual table — read-only/)
  })

  it('the constructor refuses arrays for the lookup tables', () => {
    const e = thrown(
      () =>
        new ODataV3Client({
          baseUrl: TEST_BASE_URL,
          auth: BasicAuth({ username: 'u', password: 'p' }),
          serverTimezone: TZ,
          metadataIndex: { schemaNamespace: 'StandardODATA', schemas: [], entitySetToType: [] } as never,
        }),
    )
    expect((e as InvalidArgumentError).argument).toBe('opts.metadataIndex')
  })

  it('an entity read or stream read of a virtual table is refused before any request (Copilot #372)', async () => {
    const path = 'AccumulationRegister_R/Balance()'
    for (const call of [() => client().entity(path, G).get(), () => client().entity(path, G).readStream('Файл')]) {
      const e = await caught(call)
      expect(e).toBeInstanceOf(InvalidArgumentError)
      expect((e as Error).message).toMatch(/is a virtual table — read-only, with no entity to address by key/)
    }
  })
})

describe('review r-834356e2 — reads, filters and keys by type', () => {
  it("refuses a number at the root or as a row under decimalMode 'string'", () => {
    const sopts = { ...opts, shape: { decimalMode: 'string' as const } }
    expect(() => parseV3Single('1.10', sopts)).toThrow(/Expected object at root/)
    expect(() => parseV3Collection('{"value":[1.10]}', sopts)).toThrow(/Expected an object at value\[0\]/)
  })

  it('writes a date-time operand of datedifference() and of a dateadd() comparison as datetime', () => {
    type Filter = Parameters<ReturnType<ReturnType<typeof client>['query']>['filter']>[0]
    type DateField = {
      datedifference(other: unknown, unit: string): { eq(v: number): unknown }
      dateadd(unit: string, amount: number): { gt(v: unknown): unknown }
    }
    const expr = (fn: (f: { Date: DateField }) => unknown) =>
      (
        client()
          .query('Document_Y')
          .filter(fn as unknown as Filter) as unknown as { state: { filter: { _expr: string } } }
      ).state.filter._expr
    expect(expr((f) => f.Date.datedifference('2025-01-01T00:00:00', 'day').eq(1))).toBe(
      "datedifference(Date, datetime'2025-01-01T00:00:00', 'day') eq 1",
    )
    expect(expr((f) => f.Date.dateadd('day', 1).gt('2025-01-01T00:00:00'))).toBe(
      "dateadd(Date, 'day', 1) gt datetime'2025-01-01T00:00:00'",
    )
  })

  it('writes a field whose value serializes itself as what its toJSON returns', async () => {
    let sent: unknown
    server.use(
      http.post(`${TEST_BASE_URL}/Document_Y`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await client()
      .entity('Document_Y')
      .create({ Комментарий: { toJSON: () => 'текст' } } as never)
    expect(sent).toEqual({ Комментарий: 'текст' })
  })
})

describe('review r-834356e2 — a key read once per call', () => {
  it('aims the expectVersion read and the write at one key, a boxed value read once', async () => {
    let reads = 0
    class Shifting extends String {
      override toString(): string {
        reads++
        return reads === 1 ? 'A' : 'B'
      }
    }
    const urls: string[] = []
    server.use(
      http.get(/Catalog_X\(/, ({ request }) => {
        urls.push(decodeURIComponent(new URL(request.url).pathname))
        return HttpResponse.json({ DataVersion: 'v1' })
      }),
      http.patch(/Catalog_X\(/, ({ request }) => {
        urls.push(decodeURIComponent(new URL(request.url).pathname))
        return HttpResponse.json({ Ref_Key: G, Code: 'x' })
      }),
    )
    await client()
      .entity('Catalog_X', { Code: new Shifting('?') } as never)
      .patch({ Description: 'x' } as never, { expectVersion: 'v1' })
    expect(urls).toEqual(["/odata/Catalog_X(Code='A')", "/odata/Catalog_X(Code='A')"])
    expect(reads).toBe(1)
  })
})

describe('fix-reading r-30062315 — toJSON as JSON.stringify calls it', () => {
  const post = async (body: unknown) => {
    let sent: string | undefined
    server.use(
      http.post(`${TEST_BASE_URL}/Document_Y`, async ({ request }) => {
        sent = await request.text()
        return HttpResponse.json({ Ref_Key: G })
      }),
    )
    await client()
      .entity('Document_Y')
      .create(body as never)
    return sent
  }

  it('calls a toJSON once, with the key it sits under; one resolving to undefined leaves the field out', async () => {
    const keys: string[] = []
    let calls = 0
    const row = {
      LineNumber: 1,
      toJSON(key: string) {
        keys.push(key)
        calls++
        return this
      },
    }
    const sent = await post({
      Комментарий: { toJSON: (key: string) => (key === 'Комментарий' ? 'по ключу' : 'нет') },
      Идентификатор: { toJSON: () => undefined },
      Товары: [row],
    })
    expect(JSON.parse(sent ?? '')).toEqual({ Комментарий: 'по ключу', Товары: [{ LineNumber: '1' }] })
    expect(calls).toBe(1)
    expect(keys).toEqual(['0'])
  })

  it('sends no body where the body’s toJSON returns undefined', async () => {
    const sent = await post({ toJSON: () => undefined })
    expect(sent).toBe('')
  })

  it("compares a computed number with decimal text bare, and dateadd()'s result with a date expression", () => {
    type Filter = Parameters<ReturnType<ReturnType<typeof client>['query']>['filter']>[0]
    type F = Record<
      string,
      { year(): { gt(v: unknown): unknown }; dateadd(u: string, n: number): { eq(v: unknown): unknown } }
    >
    const expr = (fn: (f: F) => unknown) =>
      (
        client()
          .query('Document_Y')
          .filter(fn as unknown as Filter) as unknown as { state: { filter: { _expr: string } } }
      ).state.filter._expr
    expect(expr((f) => f.Date?.year().gt('2020'))).toBe('year(Date) gt 2020')
    expect(expr((f) => f.Date?.dateadd('day', 1).eq(f.Date as unknown))).toBe("dateadd(Date, 'day', 1) eq Date")
  })
})
