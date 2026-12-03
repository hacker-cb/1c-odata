// #302 — a path through a reference of composite type (`Контрагент/Catalog_Контрагенты/…`, docs 17.4.6.4) is
// followed to the schema of its type. 1С's EDMX declares such a reference as two `Edm.String` properties,
// `<P>` and `<P>_Type`, and no navigation; the expanded entity comes under `<P>_Expanded`, its type named in
// the row's `<P>_Type` — only where the `$select` keeps it. Checked live (GET only, УТ 11.5):
// `Catalog_КлючиАналитикиУчетаПоПартнерам?$expand=Контрагент/Catalog_Контрагенты/Партнер` answers
// `"Контрагент_Expanded": { …, "Партнер": { … } }`, and with `$select=Контрагент/Catalog_Контрагенты/Description`
// leaves `Контрагент_Type` out.
import { BasicAuth, type MetadataIndex, ODataV3Client } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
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
  shape: { int64Mode: 'number', dateMode: 'date' },
}
const keys = index.schemas.Catalog_Ключи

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
    expect(wireSelect(index, 'Catalog_Ключи', ['Ref_Key', 'Контрагент/Catalog_Контрагенты/Скан'])).toEqual([
      'Ref_Key',
      'Контрагент/Catalog_Контрагенты/Скан_Base64Data',
      'Контрагент/Catalog_Контрагенты/Скан_Type',
    ])
    // A type the index lacks, or a reference that is no composite one: as given.
    expect(wireSelect(index, 'Catalog_Ключи', ['Контрагент/Catalog_Нет/Скан'])).toEqual(['Контрагент/Catalog_Нет/Скан'])
  })

  it('readFormat asks minimalmetadata where the referred entity comes back with a storage', () => {
    const expand = ['Контрагент/Catalog_Контрагенты']
    // Only the reference selected besides the key: none of the row's own storage, the referred one whole.
    expect(readFormat(index, 'Catalog_Ключи', { select: ['Ref_Key', 'Контрагент/Catalog_Контрагенты'], expand })).toBe(
      MINIMALMETADATA_JSON,
    )
    expect(
      readFormat(index, 'Catalog_Ключи', { select: ['Ref_Key', 'Контрагент/Catalog_Контрагенты/Скан_Type'], expand }),
    ).toBe(MINIMALMETADATA_JSON)
    expect(
      readFormat(index, 'Catalog_Ключи', { select: ['Ref_Key', 'Контрагент/Catalog_Контрагенты/Код'], expand }),
    ).toBe(NOMETADATA_JSON)
    // Through it to a navigation of the referred type — Партнеры has no storage.
    expect(
      readFormat(index, 'Catalog_Ключи', {
        select: ['Ref_Key', 'Контрагент/Catalog_Контрагенты/Партнер'],
        expand: ['Контрагент/Catalog_Контрагенты/Партнер'],
      }),
    ).toBe(NOMETADATA_JSON)
    expect(
      readFormat(index, 'Catalog_Ключи', {
        select: ['Ref_Key', 'Контрагент/Catalog_Контрагенты/*'],
        expand: ['Контрагент/Catalog_Контрагенты/*'],
      }),
    ).toBe(MINIMALMETADATA_JSON)
    // 1С expands nothing of a composite reference without its type: `Контрагент/*` brings no storage.
    expect(readFormat(index, 'Catalog_Ключи', { select: ['Ref_Key'], expand: ['Контрагент/*'] })).toBe(NOMETADATA_JSON)
  })
})

function rows(body: unknown, extra: { expand?: string[] } = {}): Record<string, unknown>[] {
  return parseV3Collection<Record<string, unknown>>(JSON.stringify(body), {
    serverTimezone: TZ,
    typeHint: 'Catalog_Ключи',
    metadataIndex: index,
    ...(extra.expand !== undefined ? { expand: extra.expand, expandAt: '' } : {}),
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

describe('parser — <P>_Expanded read with its type (#302)', () => {
  it('by the type the row names in <P>_Type — its fields, storage and navigation; the key kept as 1С sends it', () => {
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
    expect(row?.Контрагент_Expanded).toEqual({
      Ref_Key: g,
      Код: 42,
      Скан: { contentType: 'image/png', base64Data: 'eA==' },
      Партнер: { Ref_Key: g, Код: 7 },
    })
  })

  it('by the one type the query’s $expand names, where the row leaves <P>_Type out — at any depth', () => {
    const body = { value: [{ Ref_Key: g, Контрагент: g, Контрагент_Expanded: { Код: '42', Партнер: { Код: '7' } } }] }
    expect(rows(body, { expand: ['Контрагент/Catalog_Контрагенты/Партнер'] })[0]?.Контрагент_Expanded).toEqual({
      Код: 42,
      Партнер: { Код: 7 },
    })
    // Several entries in one string, as the URL joins them.
    expect(rows(body, { expand: ['Ref_Key,Контрагент/Catalog_Контрагенты'] })[0]?.Контрагент_Expanded).toMatchObject({
      Код: 42,
    })
  })

  it('schema-less where the type is named nowhere, twice in the $expand, or not held by the index', () => {
    const body = { value: [{ Контрагент: g, Контрагент_Expanded: { Код: '42' } }] }
    expect(rows(body)[0]?.Контрагент_Expanded).toEqual({ Код: '42' })
    expect(
      rows(body, { expand: ['Контрагент/Catalog_Контрагенты', 'Контрагент/Document_Договор'] })[0]?.Контрагент_Expanded,
    ).toEqual({ Код: '42' })
    expect(rows(body, { expand: ['Контрагент/Catalog_Нет'] })[0]?.Контрагент_Expanded).toEqual({ Код: '42' })
    // The row's word wins over the $expand: one it names the index lacks (`Undefined`) reads schema-less.
    const undef = { value: [{ Контрагент_Type: 'StandardODATA.Undefined', Контрагент_Expanded: { Код: '42' } }] }
    expect(rows(undef, { expand: ['Контрагент/Catalog_Контрагенты'] })[0]?.Контрагент_Expanded).toEqual({ Код: '42' })
  })

  it('the row’s type names a different entity per row', () => {
    const [a, b] = rows({
      value: [
        { Контрагент_Type: 'StandardODATA.Catalog_Контрагенты', Контрагент_Expanded: { Код: '1' } },
        { Контрагент_Type: 'StandardODATA.Document_Договор', Контрагент_Expanded: { Номер: '2', Код: '3' } },
      ],
    })
    expect(a?.Контрагент_Expanded).toEqual({ Код: 1 })
    expect(b?.Контрагент_Expanded).toEqual({ Номер: 2, Код: '3' })
  })
})

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

describe('a query through a composite reference (#302)', () => {
  it('selects the storage by halves, asks minimalmetadata, reads the expanded entity with its type', async () => {
    let url = ''
    let accept = ''
    server.use(
      http.get(/Catalog_/, ({ request }) => {
        url = decodeURIComponent(request.url)
        accept = request.headers.get('accept') ?? ''
        return HttpResponse.json({
          value: [{ Ref_Key: g, Контрагент_Expanded: { Код: '42', Скан_Base64Data: 'eA==', Скан_Type: 'image/png' } }],
        })
      }),
    )
    const client = new ODataV3Client({
      baseUrl: 'http://example.test/odata',
      auth: BasicAuth({ username: 'u', password: 'p' }),
      serverTimezone: TZ,
      metadataIndex: index,
    })
    const r = await client
      .query<Record<string, unknown>>('Catalog_Ключи')
      .select(
        'Ref_Key' as never,
        'Контрагент/Catalog_Контрагенты/Код' as never,
        'Контрагент/Catalog_Контрагенты/Скан' as never,
      )
      .expand('Контрагент/Catalog_Контрагенты' as never)
      .get()
    expect(url).toContain(
      '$select=Ref_Key,Контрагент/Catalog_Контрагенты/Код,Контрагент/Catalog_Контрагенты/Скан_Base64Data,Контрагент/Catalog_Контрагенты/Скан_Type',
    )
    expect(url).toContain(`$format=${MINIMALMETADATA_JSON}`)
    expect(accept).toBe(MINIMALMETADATA_JSON)
    expect(r.value[0]?.Контрагент_Expanded).toEqual({ Код: 42, Скан: { contentType: 'image/png', base64Data: 'eA==' } })
  })
})
