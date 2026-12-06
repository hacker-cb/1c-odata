// #302 — a path through a reference of composite type (`Контрагент/Catalog_Контрагенты/…`, docs 17.4.6.4) is
// followed to the schema of its type. 1С's EDMX declares such a reference as two `Edm.String` properties,
// `<P>` and `<P>_Type`, and no navigation; the expanded entity comes under `<P>_Expanded`, its type named in
// the row's `<P>_Type` — only where the `$select` keeps it. Checked live (GET only, УТ 11.5):
// `Catalog_КлючиАналитикиУчетаПоПартнерам?$expand=Контрагент/Catalog_Контрагенты/Партнер` answers
// `"Контрагент_Expanded": { …, "Партнер": { … } }`, and with `$select=Контрагент/Catalog_Контрагенты/Description`
// leaves `Контрагент_Type` out.
import { BasicAuth, type EntitySchema, type MetadataIndex, ODataV3Client } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ParseError } from '../../src/errors.js'
import { parseV3Collection } from '../../src/parser.js'
import { readFormat, wireSelect } from '../../src/read-format.js'
import { isCompositeReference, schemaOfPathSegments } from '../../src/schema-lookup.js'
import { MINIMALMETADATA_JSON, NOMETADATA_JSON } from '../../src/url-builder.js'

const TZ = 'Europe/Moscow'
const g = '1b949f04-b71e-11ec-abb9-00155df1a804'

const index: MetadataIndex = {
  schemaNamespace: 'StandardODATA',
  schemas: {
    Catalog_Ключи: {
      properties: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Контрагент: { type: 'Edm.String', nullable: true },
        Контрагент_Type: { type: 'Edm.String', nullable: true },
        Счёт: { type: 'Edm.Int64', nullable: true },
        Товары: { type: 'Collection(StandardODATA.Catalog_Ключи_Товары_RowType)', nullable: true },
        Файл: { type: 'Edm.Stream', nullable: true },
        Файл_Base64Data: { type: 'Edm.Binary', nullable: true },
        Файл_Type: { type: 'Edm.String', nullable: true },
      },
      valueStorages: ['Файл'],
    },
    Catalog_Ключи_Товары_RowType: {
      properties: {
        Основание: { type: 'Edm.String', nullable: true },
        Основание_Type: { type: 'Edm.String', nullable: true },
      },
    },
    Catalog_Контрагенты: {
      properties: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Код: { type: 'Edm.Int64', nullable: true },
        Партнер_Key: { type: 'Edm.Guid', nullable: true },
        Скан_Base64Data: { type: 'Edm.Binary', nullable: true },
        Скан_Type: { type: 'Edm.String', nullable: true },
      },
      valueStorages: ['Скан'],
      navigation: { Партнер: { type: 'Catalog_Партнеры' } },
    },
    Catalog_Партнеры: {
      properties: { Ref_Key: { type: 'Edm.Guid', nullable: false }, Код: { type: 'Edm.Int64', nullable: true } },
      valueStorages: [],
    },
    Document_Договор: {
      properties: { Ref_Key: { type: 'Edm.Guid', nullable: false }, Номер: { type: 'Edm.Int64', nullable: true } },
    },
  },
  entitySetToType: {
    Catalog_Ключи: 'Catalog_Ключи',
    Catalog_Контрагенты: 'Catalog_Контрагенты',
    Catalog_Партнеры: 'Catalog_Партнеры',
    Document_Договор: 'Document_Договор',
  },
}
const keys = index.schemas.Catalog_Ключи as EntitySchema

/** The root schema a read resolves its path to (`requirePathSchema`) — what `readFormat` / `wireSelect` take. */
const S = (i: MetadataIndex, type: string): EntitySchema => i.schemas[type] as EntitySchema

describe('schema-lookup — a reference of composite type', () => {
  it('is <P> beside <P>_Type, never a ValueStorage base', () => {
    expect(isCompositeReference(keys, 'Контрагент')).toBe(true)
    expect(isCompositeReference(keys, 'Файл')).toBe(false)
    expect(isCompositeReference(keys, 'Счёт')).toBe(false)
    expect(isCompositeReference(keys, 'constructor')).toBe(false)
    expect(isCompositeReference(undefined, 'Контрагент')).toBe(false)
  })

  it('leads through its type segment to that type, a navigation after it to its target', () => {
    expect(schemaOfPathSegments(index, keys, ['Контрагент', 'Catalog_Контрагенты'])).toBe(
      index.schemas.Catalog_Контрагенты,
    )
    expect(schemaOfPathSegments(index, keys, ['Контрагент', 'Catalog_Контрагенты', 'Партнер'])).toBe(
      index.schemas.Catalog_Партнеры,
    )
    expect(schemaOfPathSegments(index, keys, ['Контрагент', 'Catalog_Нет'])).toBeUndefined()
    expect(schemaOfPathSegments(index, keys, ['Контрагент'])).toBeUndefined()
    expect(schemaOfPathSegments(index, keys, ['Счёт', 'Catalog_Контрагенты'])).toBeUndefined()
  })
})

describe('read-format — select and format through a composite reference', () => {
  it('wireSelect names a storage of the referred entity by its halves', () => {
    expect(wireSelect(index, S(index, 'Catalog_Ключи'), ['Ref_Key', 'Контрагент/Catalog_Контрагенты/Скан'])).toEqual([
      'Ref_Key',
      'Контрагент/Catalog_Контрагенты/Скан_Base64Data',
      'Контрагент/Catalog_Контрагенты/Скан_Type',
    ])
    // A type the index lacks, or a reference that is no composite one: as given.
    expect(wireSelect(index, S(index, 'Catalog_Ключи'), ['Контрагент/Catalog_Нет/Скан'])).toEqual([
      'Контрагент/Catalog_Нет/Скан',
    ])
  })

  it('an $expand through it adds the reference’s <P>_Type to a $select that leaves it out — at any depth', () => {
    const expand = ['Контрагент/Catalog_Контрагенты/Партнер']
    expect(
      wireSelect(index, S(index, 'Catalog_Ключи'), ['Ref_Key', 'Контрагент/Catalog_Контрагенты/Код'], expand),
    ).toEqual(['Ref_Key', 'Контрагент/Catalog_Контрагенты/Код', 'Контрагент_Type'])
    // Named already, or the row kept whole: nothing added.
    expect(
      wireSelect(index, S(index, 'Catalog_Ключи'), ['Контрагент_Type', 'Контрагент/Catalog_Контрагенты/Код'], expand),
    ).toEqual(['Контрагент_Type', 'Контрагент/Catalog_Контрагенты/Код'])
    expect(wireSelect(index, S(index, 'Catalog_Ключи'), ['*'], expand)).toEqual(['*'])
    // No $select: nothing to add to — 1С sends every field, `_Type` among them.
    expect(wireSelect(index, S(index, 'Catalog_Ключи'), undefined, expand)).toBeUndefined()
    // Behind a navigation: the reference's `_Type` under its owner's path.
    const deep: MetadataIndex = {
      ...index,
      schemas: {
        ...index.schemas,
        Catalog_Обёртка: { properties: {}, navigation: { Ключ: { type: 'Catalog_Ключи' } } },
      },
    }
    expect(
      wireSelect(deep, S(deep, 'Catalog_Обёртка'), ['Ключ/Ref_Key'], ['Ключ/Контрагент/Catalog_Контрагенты']),
    ).toEqual(['Ключ/Ref_Key', 'Ключ/Контрагент_Type'])
    // A navigation named whole brings its fields; a composite reference's value named bare does not bring its
    // entity's — `Контрагент` is the reference, not the entity under `Контрагент_Expanded`.
    expect(wireSelect(deep, S(deep, 'Catalog_Обёртка'), ['Ключ'], ['Ключ/Контрагент/Catalog_Контрагенты'])).toEqual([
      'Ключ',
    ])
    const nested: MetadataIndex = {
      ...index,
      schemas: {
        ...index.schemas,
        Catalog_Контрагенты: {
          ...(index.schemas.Catalog_Контрагенты as EntitySchema),
          properties: {
            ...(index.schemas.Catalog_Контрагенты as EntitySchema).properties,
            Основание: { type: 'Edm.String', nullable: true },
            Основание_Type: { type: 'Edm.String', nullable: true },
          },
        },
      },
    }
    expect(
      wireSelect(
        nested,
        S(nested, 'Catalog_Ключи'),
        ['Контрагент', 'Контрагент/Catalog_Контрагенты/Код'],
        ['Контрагент/Catalog_Контрагенты/Основание/Document_Договор'],
      ),
    ).toEqual([
      'Контрагент',
      // Named, a composite field brings its `<P>_Type` at once (#389).
      'Контрагент_Type',
      'Контрагент/Catalog_Контрагенты/Код',
      'Контрагент/Catalog_Контрагенты/Основание_Type',
    ])
    // A navigation, not a composite reference: nothing added.
    expect(wireSelect(index, S(index, 'Catalog_Контрагенты'), ['Код'], ['Партнер'])).toEqual(['Код'])
  })

  it('readFormat asks minimalmetadata for any $expand through it — 1С expands it for whatever type its value has', () => {
    for (const expand of [
      ['Контрагент/Catalog_Контрагенты'],
      ['Контрагент/Catalog_Контрагенты/Партнер'],
      ['Контрагент/Document_Договор'], // no storage in the named type — another may come
    ]) {
      expect(readFormat(index, S(index, 'Catalog_Ключи'), { select: ['Ref_Key', 'Контрагент_Type'], expand })).toBe(
        MINIMALMETADATA_JSON,
      )
    }
    expect(readFormat(index, S(index, 'Catalog_Ключи'), { select: ['Ref_Key'] })).toBe(NOMETADATA_JSON)
  })
})

function rows(body: unknown): Record<string, unknown>[] {
  return parseV3Collection<Record<string, unknown>>(JSON.stringify(body), {
    serverTimezone: TZ,
    typeHint: 'Catalog_Ключи',
    metadataIndex: index,
  }).value
}

const REFERRED = {
  Ref_Key: g,
  Код: '42',
  Скан_Base64Data: 'eA==',
  Скан_Type: 'image/png',
  'Партнер@navigationLinkUrl': 'x',
  Партнер: { Ref_Key: g, Код: '7' },
}

describe('parser — <P>_Expanded read with the type its row names (#302)', () => {
  it('by <P>_Type — its fields, storage and navigation; the key kept as 1С sends it', () => {
    const [row] = rows({
      value: [
        {
          Ref_Key: g,
          Контрагент: g,
          Контрагент_Type: 'StandardODATA.Catalog_Контрагенты',
          'Контрагент_Expanded@navigationLinkUrl': 'x',
          Контрагент_Expanded: REFERRED,
        },
      ],
    })
    expect(row).not.toHaveProperty('Контрагент_Expanded@navigationLinkUrl')
    expect(row?.Контрагент).toBe(g)
    expect(row?.Контрагент_Type).toBe('StandardODATA.Catalog_Контрагенты')
    expect(row?.Контрагент_Expanded).toEqual({
      Ref_Key: g,
      Код: 42,
      Скан: { contentType: 'image/png', base64Data: 'eA==' },
      Партнер: { Ref_Key: g, Код: 7 },
    })
  })

  it('a different type per row, each with its own schema', () => {
    const [a, b] = rows({
      value: [
        { Контрагент_Type: 'StandardODATA.Catalog_Контрагенты', Контрагент_Expanded: { Код: '1' } },
        { Контрагент_Type: 'StandardODATA.Document_Договор', Контрагент_Expanded: { Номер: '2' } },
      ],
    })
    expect(a?.Контрагент_Expanded).toEqual({ Код: 1 })
    expect(b?.Контрагент_Expanded).toEqual({ Номер: 2 })
    // A field Document_Договор's schema does not declare is outside it — never read by another row's type (#370).
    expect(() =>
      rows({
        value: [{ Контрагент_Type: 'StandardODATA.Document_Договор', Контрагент_Expanded: { Номер: '2', Код: '3' } }],
      }),
    ).toThrow(expect.objectContaining({ fields: ['value[0].Контрагент_Expanded.Код'] }))
  })

  it('a ParseError naming the field, never a value read without its schema, with no <P>_Type, an empty one, or one the index does not hold (#367)', () => {
    for (const [named, message] of [
      [
        {},
        /^Field value\[0\]\.Контрагент_Expanded: the row names no entity type for it in Контрагент_Type \(got none\)$/,
      ],
      [
        { Контрагент_Type: '' },
        'Field value[0].Контрагент_Expanded: the row names no entity type for it in Контрагент_Type (got string "")',
      ],
      // `<P>_Type` is itself an Edm.String: a number there fails by its own type first (#368).
      [{ Контрагент_Type: 5 }, 'Field value[0].Контрагент_Type: expected a value of Edm.String, got number 5'],
      [
        { Контрагент_Type: 'Collection(StandardODATA.Catalog_Контрагенты)' },
        'Field value[0].Контрагент_Expanded: the row names no entity type for it in Контрагент_Type (got string "Collection(StandardODATA.Catalog_Контрагенты)")',
      ],
      [
        { Контрагент_Type: 'StandardODATA.Undefined' },
        'Field value[0].Контрагент_Expanded: no schema for its type StandardODATA.Undefined',
      ],
    ] as const) {
      const read = () => rows({ value: [{ ...named, Контрагент_Expanded: { Код: '1x' } }] })
      expect(read).toThrow(ParseError)
      // A ParseError — the departures from the schema a SchemaGapError, its subclass (#370).
      expect(read).toThrow(
        typeof message === 'string' ? expect.objectContaining({ name: 'ParseError', message }) : message,
      )
    }
    // A null entity needs no schema.
    expect(rows({ value: [{ Контрагент_Expanded: null }] })[0]?.Контрагент_Expanded).toBeNull()
  })

  it('a declared navigation named `<P>_Expanded` stays a navigation — read by its target, never by `<P>_Type`', () => {
    const withNav: MetadataIndex = {
      ...index,
      schemas: {
        ...index.schemas,
        Catalog_Ключи: { ...keys, navigation: { Контрагент_Expanded: { type: 'Catalog_Нет' } } },
      },
    }
    const read = () =>
      parseV3Collection<Record<string, unknown>>(
        JSON.stringify({
          value: [{ Контрагент_Type: 'StandardODATA.Catalog_Контрагенты', Контрагент_Expanded: { Код: '1x' } }],
        }),
        { serverTimezone: TZ, typeHint: 'Catalog_Ключи', metadataIndex: withNav },
      )
    // Its target the index does not hold: a ParseError naming that target, not a read by `Контрагент_Type`.
    expect(read).toThrow(
      expect.objectContaining({
        name: 'ParseError',
        message: 'Field value[0].Контрагент_Expanded: no schema for its type Catalog_Нет',
      }),
    )
  })
})

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const client = () =>
  new ODataV3Client({
    baseUrl: 'http://example.test/odata',
    auth: BasicAuth({ username: 'u', password: 'p' }),
    serverTimezone: TZ,
    metadataIndex: index,
  })

describe('a query through a composite reference (#302)', () => {
  it('asks <P>_Type and minimalmetadata; reads the entity by the type 1С actually sent, not the $expand’s', async () => {
    let url = ''
    let accept = ''
    server.use(
      http.get(/Catalog_/, ({ request }) => {
        url = decodeURIComponent(request.url)
        accept = request.headers.get('accept') ?? ''
        // As measured live: `$expand=Контрагент/Catalog_Контрагенты`, yet a row referring to another type gets
        // that entity, whole.
        return HttpResponse.json({
          value: [
            {
              Ref_Key: g,
              Контрагент_Type: 'StandardODATA.Catalog_Контрагенты',
              Контрагент_Expanded: { Код: '42', Скан_Base64Data: 'eA==', Скан_Type: 'image/png' },
            },
            {
              Ref_Key: g,
              Контрагент_Type: 'StandardODATA.Document_Договор',
              Контрагент_Expanded: { Ref_Key: g, Номер: '17' },
            },
          ],
        })
      }),
    )
    const r = await client()
      .query<Record<string, unknown>>('Catalog_Ключи')
      .select(
        'Ref_Key' as never,
        'Контрагент/Catalog_Контрагенты/Код' as never,
        'Контрагент/Catalog_Контрагенты/Скан' as never,
      )
      .expand('Контрагент/Catalog_Контрагенты' as never)
      .get()
    expect(url).toContain(
      '$select=Ref_Key,Контрагент/Catalog_Контрагенты/Код,Контрагент/Catalog_Контрагенты/Скан_Base64Data,Контрагент/Catalog_Контрагенты/Скан_Type,Контрагент_Type',
    )
    expect(url).toContain(`$format=${MINIMALMETADATA_JSON}`)
    expect(accept).toBe(MINIMALMETADATA_JSON)
    expect(r.value[0]?.Контрагент_Expanded).toEqual({ Код: 42, Скан: { contentType: 'image/png', base64Data: 'eA==' } })
    // Document_Договор's own schema: `Номер` an Int64 — never read by the `$expand`'s type.
    expect(r.value[1]?.Контрагент_Expanded).toEqual({ Ref_Key: g, Номер: 17 })
  })

  it('count() sends the same $select as get(), <P>_Type included — it counts the rows get() returns', async () => {
    const urls: string[] = []
    server.use(
      http.get(/Catalog_/, ({ request }) => {
        urls.push(decodeURIComponent(request.url))
        return request.url.includes('/$count') ? new HttpResponse('1') : HttpResponse.json({ value: [] })
      }),
    )
    const q = client()
      .query<Record<string, unknown>>('Catalog_Ключи')
      .select('Ref_Key' as never, 'Контрагент/Catalog_Контрагенты/Код' as never)
      .expand('Контрагент/Catalog_Контрагенты' as never)
    await q.get()
    await q.count()
    const selects = urls.map((u) => /\$select=([^&]*)/.exec(u)?.[1])
    expect(selects).toEqual([
      'Ref_Key,Контрагент/Catalog_Контрагенты/Код,Контрагент_Type',
      'Ref_Key,Контрагент/Catalog_Контрагенты/Код,Контрагент_Type',
    ])
  })

  it('a row without <P>_Type fails the read: its expanded entity has no schema to be read by (#367)', async () => {
    server.use(http.get(/Catalog_/, () => HttpResponse.json({ value: [{ Контрагент_Expanded: { Код: '42' } }] })))
    const read = client()
      .query<Record<string, unknown>>('Catalog_Ключи')
      .expand('Контрагент/Catalog_Контрагенты' as never)
      .get()
    await expect(read).rejects.toThrow(ParseError)
    await expect(read).rejects.toThrow(/Field value\[0\]\.Контрагент_Expanded: the row names no entity type/)
  })
})
