// #300 — the rows of a register's virtual table are read with the schema of the
// type 1С declares them to have (`MetadataIndex.functions`, from each
// `FunctionImport`'s `ReturnType`): `query('<Set>/SliceLast()')`,
// `client.register(set)` and `client.functions.<Set>.<Function>()` alike.
// Before, every such path was looked up whole in `entitySetToType`, missed, and
// the rows went schema-less: `Edm.Int64` a string, dates by the heuristic.
// Checked live (GET only, УТ 11.5): `InformationRegister_КурсыВалют/SliceLast()`
// sends `Кратность` (Edm.Int64) as `"1"`; `Balance()` answers with
// `odata.metadata …#Collection(StandardODATA.AccumulationRegister_ТоварыНаСкладах_Balance)`.
import {
  BasicAuth,
  InvalidArgumentError,
  MetadataError,
  type MetadataIndex,
  ODataV3Client,
  OneCDateTime,
  parseMetadataIndex,
  UnknownSchemaNameError,
} from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseOptsFor } from '../../src/parser.js'
import { readPathParts, schemaOfPath, typeNameOfPath } from '../../src/schema-lookup.js'
import { MINIMALMETADATA_JSON, NOMETADATA_JSON } from '../../src/url-builder.js'

const TZ = 'Europe/Moscow'

const index: MetadataIndex = {
  schemaNamespace: 'StandardODATA',
  schemas: {
    InformationRegister_Курсы: {
      properties: {
        Period: { type: 'Edm.DateTime', nullable: false },
        Валюта_Key: { type: 'Edm.Guid', nullable: false },
        Источник: { type: 'Edm.Guid', nullable: true },
        Кратность: { type: 'Edm.Int64', nullable: true },
      },
      navigation: { Валюта: { type: 'Catalog_Валюты' } },
    },
    Catalog_Валюты: {
      properties: { Ref_Key: { type: 'Edm.Guid', nullable: false }, Code: { type: 'Edm.Int64', nullable: true } },
    },
    AccumulationRegister_Товары: { properties: { Recorder: { type: 'Edm.String', nullable: false } } },
    AccumulationRegister_Товары_Balance: {
      properties: {
        Номенклатура_Key: { type: 'Edm.Guid', nullable: true },
        Счётчик: { type: 'Edm.Int64', nullable: true },
      },
    },
    InformationRegister_Файлы: {
      properties: {
        Period: { type: 'Edm.DateTime', nullable: false },
        Файл_Base64Data: { type: 'Edm.Binary', nullable: true },
        Файл_Type: { type: 'Edm.String', nullable: true },
      },
      valueStorages: ['Файл'],
    },
  },
  entitySetToType: {
    InformationRegister_Курсы: 'InformationRegister_Курсы',
    Catalog_Валюты: 'Catalog_Валюты',
    AccumulationRegister_Товары: 'AccumulationRegister_Товары',
    InformationRegister_Файлы: 'InformationRegister_Файлы',
  },
  functions: {
    InformationRegister_Курсы: {
      SliceLast: { type: 'InformationRegister_Курсы' },
      SliceFirst: { type: 'InformationRegister_Курсы' },
    },
    AccumulationRegister_Товары: {
      Balance: { type: 'AccumulationRegister_Товары_Balance' },
      Turnovers: { type: 'AccumulationRegister_Товары_Turnover' }, // dangling: no load lets it through (#367)
    },
    InformationRegister_Файлы: { SliceLast: { type: 'InformationRegister_Файлы' } },
  },
}

describe('typeNameOfPath', () => {
  it.each([
    ['InformationRegister_Курсы', 'InformationRegister_Курсы'],
    ['InformationRegister_Курсы/SliceLast', 'InformationRegister_Курсы'],
    ['InformationRegister_Курсы/SliceLast()', 'InformationRegister_Курсы'],
    [
      "InformationRegister_Курсы/SliceFirst(Period=datetime'2025-01-01T00:00:00',Condition='a/b(c)')",
      'InformationRegister_Курсы',
    ],
    ['AccumulationRegister_Товары/Balance()', 'AccumulationRegister_Товары_Balance'],
    ["AccumulationRegister_Товары/Balance(Condition='a'')/b(')", 'AccumulationRegister_Товары_Balance'],
  ])('%s → %s', (path, type) => {
    expect(typeNameOfPath(index, path)).toBe(type)
  })

  it.each([
    'AccumulationRegister_Товары/Turnovers()', // a type the index does not hold
    'AccumulationRegister_Товары/Unknown()',
    'AccumulationRegister_Товары/Balance()/$count',
    'AccumulationRegister_Товары/constructor()',
    'constructor/SliceLast()',
    'Catalog_Валюты/SliceLast()',
    "Catalog_Валюты(guid'x')",
    // A segment after the call — a navigation of a row, say — is no virtual table's rows.
    "InformationRegister_Курсы/SliceLast(Period=datetime'2025-01-01T00:00:00')/Валюта(guid'x')",
    'InformationRegister_Курсы/SliceLast()x',
    'InformationRegister_Курсы/SliceLast(',
    'InformationRegister_Курсы/',
  ])('%s → undefined', (path) => {
    expect(typeNameOfPath(index, path)).toBeUndefined()
  })

  it('an index without functions types no virtual table — its set still its own', () => {
    const { functions: _, ...old } = index
    expect(typeNameOfPath(old, 'InformationRegister_Курсы/SliceLast()')).toBeUndefined()
    expect(typeNameOfPath(old, 'InformationRegister_Курсы')).toBe('InformationRegister_Курсы')
    expect(schemaOfPath(index, 'AccumulationRegister_Товары/Balance()')).toBe(
      index.schemas.AccumulationRegister_Товары_Balance,
    )
  })

  it('a non-string path, and a functions entry of another shape, name nothing — never a TypeError', () => {
    expect(typeNameOfPath(index, 123 as unknown as string)).toBeUndefined()
    const odd = {
      ...index,
      functions: { InformationRegister_Курсы: null, AccumulationRegister_Товары: { Balance: 5 } },
    }
    expect(typeNameOfPath(odd as unknown as MetadataIndex, 'InformationRegister_Курсы/SliceLast()')).toBeUndefined()
    expect(typeNameOfPath(odd as unknown as MetadataIndex, 'AccumulationRegister_Товары/Balance()')).toBeUndefined()
    const none = { ...index, functions: null }
    expect(typeNameOfPath(none as unknown as MetadataIndex, 'AccumulationRegister_Товары/Balance()')).toBeUndefined()
  })

  it('a path the index lists as a set whole stays its set’s', () => {
    const listed: MetadataIndex = {
      ...index,
      entitySetToType: { ...index.entitySetToType, 'InformationRegister_Курсы/SliceLast()': 'Catalog_Валюты' },
    }
    expect(typeNameOfPath(listed, 'InformationRegister_Курсы/SliceLast()')).toBe('Catalog_Валюты')
  })

  it('parseOptsFor types a virtual table by it', () => {
    expect(
      parseOptsFor({ serverTimezone: TZ, metadataIndex: index }, 'AccumulationRegister_Товары/Balance').typeHint,
    ).toBe('AccumulationRegister_Товары_Balance')
  })
})

describe('readPathParts — the one rule a path is taken apart by (#407)', () => {
  it.each([
    ['InformationRegister_Курсы', { kind: 'set', set: 'InformationRegister_Курсы' }],
    [
      'InformationRegister_Курсы/SliceLast',
      { kind: 'call', set: 'InformationRegister_Курсы', fn: 'SliceLast', args: {} },
    ],
    [
      "AccumulationRegister_Товары/Balance(Dimensions='Номенклатура,Склад',Condition='a/b(c)')",
      {
        kind: 'call',
        set: 'AccumulationRegister_Товары',
        fn: 'Balance',
        args: { Dimensions: 'Номенклатура,Склад', Condition: 'a/b(c)' },
      },
    ],
    // An unknown set or function is still a call by its shape: whether the index holds it is the reader's to ask.
    ['Нет/Balance()', { kind: 'call', set: 'Нет', fn: 'Balance', args: {} }],
    ['InformationRegister_Курсы/SliceLast()/Валюта', { kind: 'other', set: 'InformationRegister_Курсы' }],
    ['InformationRegister_Курсы/', { kind: 'other', set: 'InformationRegister_Курсы' }],
  ] as const)('%s', (path, parts) => {
    expect(readPathParts(index, path)).toEqual(parts)
  })

  it('a query of a virtual table over an index whose functions are null is refused by name, never a TypeError', async () => {
    const none = { ...index, functions: null } as unknown as MetadataIndex
    const c = new ODataV3Client({
      baseUrl: 'http://example.test/odata',
      auth: BasicAuth({ username: 'u', password: 'p' }),
      serverTimezone: TZ,
      metadataIndex: none,
    })
    const e = await c
      .query('AccumulationRegister_Товары/Balance()')
      .get()
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(UnknownSchemaNameError)
  })

  it('a path the index lists whole is a set, a slash in it or not — as typeNameOfPath reads it', () => {
    const listed: MetadataIndex = {
      ...index,
      entitySetToType: { ...index.entitySetToType, 'AccumulationRegister_Товары/Balance()': 'Catalog_Валюты' },
    }
    expect(readPathParts(listed, 'AccumulationRegister_Товары/Balance()')).toEqual({
      kind: 'set',
      set: 'AccumulationRegister_Товары/Balance()',
    })
  })
})

describe('parseMetadataIndex — functions', () => {
  it('accepts the shape', () => {
    const data = JSON.parse(JSON.stringify(index))
    delete data.functions.AccumulationRegister_Товары.Turnovers
    expect(parseMetadataIndex(data).functions).toEqual(data.functions)
  })

  it('refuses a dangling row type — no virtual table is read without its schema (#367)', () => {
    expect(() => parseMetadataIndex(JSON.parse(JSON.stringify(index)))).toThrow(
      'Invalid metadata at <metadata index> $.functions.AccumulationRegister_Товары.Turnovers.type: type "AccumulationRegister_Товары_Turnover" is not in $.schemas',
    )
  })

  it.each([
    [{ functions: [] }, '$.functions: expected object, got array'],
    [{ functions: { S: 1 } }, '$.functions.S: expected object, got number'],
    [{ functions: { S: { F: 'T' } } }, '$.functions.S.F: expected object, got string'],
    [{ functions: { S: { F: { type: 1 } } } }, '$.functions.S.F.type: expected string, got number'],
  ])('refuses %j', (extra, message) => {
    expect(() => parseMetadataIndex({ ...index, ...extra })).toThrow(MetadataError)
    expect(() => parseMetadataIndex({ ...index, ...extra })).toThrow(message)
  })
})

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const baseUrl = 'http://example.test/odata'
const auth = BasicAuth({ username: 'u', password: 'p' })
const client = () => new ODataV3Client({ baseUrl, auth, serverTimezone: TZ, metadataIndex: index })
const guid = '30566671-9d43-11ed-abc1-00155d102d01'

const SLICE_ROW = {
  Period: '2026-05-05T00:00:00',
  Валюта_Key: guid,
  Кратность: '1',
  'Валюта@navigationLinkUrl': 'x',
}

describe('query over a virtual table (#300)', () => {
  it("query('<Set>/SliceLast()') reads rows with the register's schema, an expanded entity with its own", async () => {
    let url = ''
    server.use(
      http.get(/InformationRegister_%D0%9A/, ({ request }) => {
        url = decodeURIComponent(request.url)
        return HttpResponse.json({ value: [{ ...SLICE_ROW, Валюта: { Ref_Key: guid, Code: '840' } }] })
      }),
    )
    const r = await client()
      .query<{ Period: OneCDateTime; Источник: string; Кратность: number; Валюта?: unknown }>(
        'InformationRegister_Курсы/SliceLast()',
      )
      .filter((f) => f.Источник.eq(guid))
      .expand('Валюта')
      .get()
    expect(r.value[0]?.Кратность).toBe(1)
    expect(OneCDateTime.isOneCDateTime(r.value[0]?.Period)).toBe(true)
    expect((r.value[0]?.Валюта as Record<string, unknown> | undefined)?.Code).toBe(840)
    // `Источник` is no `*_Key`: only the row type makes it a GUID for the filter.
    expect(url).toContain(`Источник eq guid'${guid}'`)
  })

  it('a row type with a storage: the select names its halves, the reply is read in minimalmetadata and grouped', async () => {
    let url = ''
    let accept = ''
    server.use(
      http.get(/InformationRegister_%D0%A4/, ({ request }) => {
        url = decodeURIComponent(request.url)
        accept = request.headers.get('accept') ?? ''
        return HttpResponse.json({
          value: [{ Period: '2026-01-01T00:00:00', Файл_Base64Data: 'eA==', Файл_Type: 'text/plain' }],
        })
      }),
    )
    const r = await client()
      .query<Record<string, unknown>>('InformationRegister_Файлы/SliceLast()')
      .select('Period', 'Файл')
      .get()
    expect(url).toContain('$select=Period,Файл_Base64Data,Файл_Type')
    expect(url).toContain(`$format=${MINIMALMETADATA_JSON}`)
    expect(accept).toBe(MINIMALMETADATA_JSON)
    expect(r.value[0]?.Файл).toEqual({ contentType: 'text/plain', base64Data: 'eA==' })
  })

  it('a function whose row type the index lacks is refused before any request (#367)', async () => {
    await expect(
      client().query<Record<string, unknown>>('AccumulationRegister_Товары/Turnovers()').get(),
    ).rejects.toThrow(InvalidArgumentError)
  })
})

describe('client.register(...) and client.functions over a virtual table (#300)', () => {
  it('sliceLast() reads rows with the register schema', async () => {
    server.use(http.get(/SliceLast/, () => HttpResponse.json({ value: [SLICE_ROW] })))
    const rows = await client().register('InformationRegister_Курсы').sliceLast<Record<string, unknown>>()
    expect(rows[0]?.Кратность).toBe(1)
    expect(rows[0]).not.toHaveProperty('Валюта@navigationLinkUrl')
  })

  it('balance() reads rows with <type>_Balance, nometadata where it has no storage', async () => {
    let accept = ''
    server.use(
      http.get(/Balance/, ({ request }) => {
        accept = request.headers.get('accept') ?? ''
        return HttpResponse.json({ value: [{ Номенклатура_Key: guid, Счётчик: '12' }] })
      }),
    )
    const rows = await client().register('AccumulationRegister_Товары').balance<Record<string, unknown>>()
    expect(rows[0]?.Счётчик).toBe(12)
    expect(accept).toBe(NOMETADATA_JSON)
  })

  it('a register slice with a storage: select by halves, minimalmetadata, grouped — its /$count with the same select', async () => {
    const urls: string[] = []
    let accept = ''
    server.use(
      http.get(/InformationRegister_%D0%A4/, ({ request }) => {
        urls.push(decodeURIComponent(request.url))
        if (request.url.includes('/$count')) return new HttpResponse('1')
        accept = request.headers.get('accept') ?? ''
        return HttpResponse.json({ value: [{ Файл_Base64Data: 'eA==', Файл_Type: 'text/plain' }] })
      }),
    )
    const page = await client()
      .register('InformationRegister_Файлы')
      .sliceLast<Record<string, unknown>>({}, { select: ['Файл'], count: true })
    expect(page.value[0]?.Файл).toEqual({ contentType: 'text/plain', base64Data: 'eA==' })
    expect(page.count).toBe(1)
    expect(accept).toBe(MINIMALMETADATA_JSON)
    for (const u of urls) expect(u).toContain('$select=Файл_Base64Data,Файл_Type')
    expect(urls.find((u) => !u.includes('/$count'))).toContain(`$format=${MINIMALMETADATA_JSON}`)
    expect(urls.find((u) => u.includes('/$count'))).not.toContain('$format')
  })

  it('client.functions over a row type with a storage asks minimalmetadata in the URL and in Accept', async () => {
    let url = ''
    let accept = ''
    server.use(
      http.get(/SliceLast/, ({ request }) => {
        url = decodeURIComponent(request.url)
        accept = request.headers.get('accept') ?? ''
        return HttpResponse.json({ value: [{ Файл_Base64Data: 'eA==', Файл_Type: 'text/plain' }] })
      }),
    )
    const functions = client().functions as Record<string, Record<string, () => Promise<Record<string, unknown>[]>>>
    const rows = await functions.InformationRegister_Файлы?.SliceLast?.()
    expect(rows?.[0]?.Файл).toEqual({ contentType: 'text/plain', base64Data: 'eA==' })
    expect(url).toContain(`$format=${MINIMALMETADATA_JSON}`)
    expect(accept).toBe(MINIMALMETADATA_JSON)
  })

  it('client.functions.<Set>.<Function>() reads rows with the row type', async () => {
    server.use(http.get(/Balance/, () => HttpResponse.json({ value: [{ Счётчик: '3' }] })))
    const functions = client().functions as Record<string, Record<string, () => Promise<Record<string, unknown>[]>>>
    const rows = await functions.AccumulationRegister_Товары?.Balance?.()
    expect(rows?.[0]?.Счётчик).toBe(3)
  })
})
