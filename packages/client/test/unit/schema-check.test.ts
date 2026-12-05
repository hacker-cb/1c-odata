// #369: every name a request carries is checked against the client's current schema before the request — its
// entity set or virtual table, `$select` / `$orderby` / `$expand`, the fields of its filter DSL — an
// `UnknownSchemaNameError` with where it is, when the schema was loaded and similar names; nothing goes to 1С.

import { readFileSync } from 'node:fs'
import { InvalidArgumentError, type ODataV3Client, QueryBuilder, UnknownSchemaNameError } from '@1c-odata/client'
import { and, any, raw } from '@1c-odata/client/filter'
import { describe, expect, it, vi } from 'vitest'
import { noteSchemaLoadedAt, requirePathSchema, similarNames } from '../../src/query/schema-check.js'
import { CATALOG_FIELDS, testClient, testIndex, withCommonSets } from '../fixtures/schema.js'

const SPEC = {
  sets: {
    Catalog_X: {
      properties: {
        ...CATALOG_FIELDS,
        Owner_Key: 'Edm.Guid',
        Метка: 'Edm.String',
        Файл: 'Edm.Stream',
        Файл_Base64Data: 'Edm.Binary',
        Файл_Type: 'Edm.String',
      },
      navigation: { Owner: 'Catalog_Валюты' },
    },
    Document_Y: {
      properties: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Number: 'Edm.String',
        Договор: 'Edm.String',
        Договор_Type: 'Edm.String',
        Контрагент_Key: 'Edm.Guid',
        Товары: 'Collection(Document_Y_Товары_RowType)',
        Метки: 'Collection(Edm.String)',
        Метка: 'Edm.Guid',
        ValueType: 'TypeDescription',
      },
      navigation: { Контрагент: 'Catalog_X' },
    },
  },
  complex: {
    TypeDescription: { Types: 'Collection(Edm.String)', NumberQualifiers: 'NumberQualifiers' },
    NumberQualifiers: { Digits: 'Edm.Int64', FractionDigits: 'Edm.Int64' },
    Document_Y_Товары_RowType: { LineNumber: 'Edm.Int64', Номенклатура_Key: 'Edm.Guid', Количество: 'Edm.Double' },
  },
}

/** Rows as a caller types them — the typos among the fields, so the compiler lets them through to the check. */
interface CatalogRow {
  Code: string
  Coode: string
  Nope: number
  'Owner/Descriptio': string
}
interface DocRow {
  /** A string in the schema — typed as a collection here, for `any()` to take it. */
  Number: { X: number }[]
  Товары: { Количество: number; Колчество: number }[]
}

/** A client on `SPEC` whose every request is recorded and answered with an empty collection. */
function client(): { c: ODataV3Client; sent: string[] } {
  const sent: string[] = []
  const fetch = vi.fn(async (url: string) => {
    sent.push(url)
    const body = url.includes('/$count') ? '0' : JSON.stringify({ 'odata.metadata': 'm', value: [] })
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return { c: testClient(SPEC, { fetch }), sent }
}

async function rejection(p: Promise<unknown>): Promise<UnknownSchemaNameError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  )
  expect(e).toBeInstanceOf(UnknownSchemaNameError)
  return e as UnknownSchemaNameError
}

describe('the path a request goes to', () => {
  it('an unknown entity set: place entitySet, similar sets, no request', async () => {
    const { c, sent } = client()
    const e = await rejection(c.query('Catalog_Валютыы').get())
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect(e.name).toBe('UnknownSchemaNameError')
    expect(e).toMatchObject({
      place: 'entitySet',
      argument: 'entitySet',
      entitySet: 'Catalog_Валютыы',
      path: 'Catalog_Валютыы',
      segment: 'Catalog_Валютыы',
      owner: undefined,
      received: 'Catalog_Валютыы',
    })
    expect(e.suggestions[0]).toBe('Catalog_Валюты')
    expect(e.message).toMatch(/^"Catalog_Валютыы" is not in the schema: the schema has no entity set "Catalog_Валютыы"/)
    expect(e.message).toMatch(/Similar: Catalog_Валюты/)
    expect(e.message).toMatch(/SchemaSource\.refresh\(\)/)
    expect(sent).toEqual([])
  })

  it('a set named without its kind, or with a Russian kind, suggests it by the name after the kind', async () => {
    const { c } = client()
    expect((await rejection(c.query('Валюты').get())).suggestions).toContain('Catalog_Валюты')
    expect((await rejection(c.query('Справочник_Валюты').get())).suggestions).toContain('Catalog_Валюты')
  })

  it('an unknown virtual table of a known set: its owner is the set, similar tables of it', async () => {
    const { c } = client()
    const e = await rejection(c.query('AccumulationRegister_X/Balanse()').get())
    expect(e).toMatchObject({ place: 'entitySet', owner: 'AccumulationRegister_X', segment: 'Balanse' })
    expect(e.suggestions).toEqual(['Balance'])
    expect(e.message).toMatch(/AccumulationRegister_X has no virtual table "Balanse"/)
  })

  it('a write to an unknown set is refused the same way, before any request', async () => {
    const { c, sent } = client()
    await rejection(c.entity('Catalog_Y').create({}))
    expect(sent).toEqual([])
  })

  it('a load time no Date can show is left out of the message, not a RangeError', () => {
    const index = testIndex(withCommonSets(SPEC))
    let e: unknown
    try {
      requirePathSchema(index, 'Catalog_Z', -9e15)
    } catch (err) {
      e = err
    }
    expect(e).toBeInstanceOf(UnknownSchemaNameError)
    expect((e as UnknownSchemaNameError).schemaLoadedAt).toBe(-9e15)
    expect((e as Error).message).not.toContain('schema loaded')
  })

  it('the time is the snapshot of the call’s client, not the first client of a shared index', async () => {
    const index = testIndex(withCommonSets(SPEC))
    noteSchemaLoadedAt(index, 1000)
    const c = testClient(SPEC, { metadataIndex: index })
    const e = await rejection(c.query('Catalog_Z').get())
    expect(e.schemaLoadedAt).toBe(c.schema.loadedAt)
  })

  it('the error tells when the schema was loaded', async () => {
    const before = Date.now()
    const { c } = client()
    const e = await rejection(c.query('Catalog_Z').get())
    expect(e.schemaLoadedAt).toBeGreaterThanOrEqual(before)
    expect(e.schemaLoadedAt).toBe(c.schema.loadedAt)
    expect(e.message).toContain(`schema loaded ${new Date(c.schema.loadedAt).toISOString()}`)
  })
})

describe('$select', () => {
  it('an unknown field: place, path, segment, owner, similar fields — and no request', async () => {
    const { c, sent } = client()
    const e = await rejection(c.query('Catalog_X').select('Ref_Key', 'Descriptoin').get())
    expect(e).toMatchObject({
      place: '$select',
      argument: '$select',
      entitySet: 'Catalog_X',
      path: 'Descriptoin',
      segment: 'Descriptoin',
      owner: 'Catalog_X',
    })
    expect(e.suggestions).toEqual(['Description'])
    expect(e.message).toMatch(
      /^Unknown name in \$select "Descriptoin" of "Catalog_X": Catalog_X has no field "Descriptoin"/,
    )
    expect(sent).toEqual([])
  })

  it('reads an entry as 1С reads the URL: comma-separated, trimmed', async () => {
    const { c } = client()
    const e = await rejection(
      c
        .query('Catalog_X')
        .select('Ref_Key, Cod' as never)
        .get(),
    )
    expect(e).toMatchObject({ path: 'Cod', segment: 'Cod' })
    expect(e.suggestions).toContain('Code')
  })

  it('takes every name the schema holds: fields, *, **, a storage base, a navigation and a path through it', async () => {
    const { c, sent } = client()
    await c.query('Catalog_X').select('*').get()
    await c.query('Catalog_X').select('**').get()
    await c.query('Catalog_X').select('Файл').get()
    await c.query('Catalog_X').select('Файл_Base64Data', 'Файл_Type').get()
    await c.query('Catalog_X').select('Owner', 'Owner/Description', 'Owner/*').expand('Owner').get()
    await c.query('Document_Y').select('Товары/Номенклатура_Key', 'Товары/*').get()
    expect(sent).toHaveLength(6)
  })

  it('an unknown field under a navigation names the target type as the owner', async () => {
    const { c } = client()
    const e = await rejection(c.query('Catalog_X').select('Owner/Descripton').expand('Owner').get())
    expect(e).toMatchObject({ path: 'Owner/Descripton', segment: 'Descripton', owner: 'Catalog_Валюты' })
    expect(e.suggestions).toEqual(['Description'])
  })

  it('a field followed by more segments: it is no navigation, tabular part or composite reference', async () => {
    const { c } = client()
    const e = await rejection(c.query('Catalog_X').select('Code/Description').get())
    expect(e).toMatchObject({ segment: 'Code', owner: 'Catalog_X' })
    expect(e.message).toMatch(/no navigation, tabular part or composite reference "Code"/)
    expect(e.suggestions).toEqual([])
  })

  it('a composite reference goes on through any type the schema holds; an unknown type segment is refused', async () => {
    const { c, sent } = client()
    await c.query('Document_Y').select('Договор/Catalog_X/Description').expand('Договор/Catalog_X').get()
    expect(sent).toHaveLength(1)
    const e = await rejection(c.query('Document_Y').select('Договор/Catalog_Xx/Description').get())
    expect(e).toMatchObject({ segment: 'Catalog_Xx', owner: 'Document_Y.Договор' })
    expect(e.suggestions).toContain('Catalog_X')
    const f = await rejection(c.query('Document_Y').select('Договор/Catalog_X/Descr').get())
    expect(f).toMatchObject({ segment: 'Descr', owner: 'Catalog_X' })
  })
})

describe('$select — what 1С reads beyond the EDMX, and what a path cannot go through', () => {
  it('presentation fields: Presentation, <field>____Presentation, *____Presentation (docs 17.4)', async () => {
    const { c, sent } = client()
    await c
      .query('Catalog_X')
      .select('Ref_Key', 'Presentation', 'Code____Presentation', 'Owner____Presentation', '*____Presentation' as never)
      .get()
    expect(sent).toHaveLength(1)
    const e = await rejection(
      c
        .query('Catalog_X')
        .select('Cod____Presentation' as never)
        .get(),
    )
    expect(e).toMatchObject({ place: '$select', segment: 'Cod____Presentation' })
    // Not of a tabular part, nor of a ValueStorage (docs 17.4).
    await rejection(
      c
        .query('Document_Y')
        .select('Товары____Presentation' as never)
        .get(),
    )
    await rejection(
      c
        .query('Catalog_X')
        .select('Файл____Presentation' as never)
        .get(),
    )
    await rejection(
      c
        .query('Catalog_X')
        .select('Файл_Base64Data____Presentation' as never)
        .get(),
    )
    // Nor any presentation field among a tabular part's rows.
    for (const name of ['Товары/Presentation', 'Товары/*____Presentation', 'Товары/Количество____Presentation']) {
      await rejection(
        c
          .query('Document_Y')
          .select(name as never)
          .get(),
      )
    }
  })

  it('a path through a complex value; a collection of primitives has nothing under it', async () => {
    const { c, sent } = client()
    await c
      .query('Document_Y')
      .select('ValueType/NumberQualifiers/Digits', 'ValueType/Types' as never)
      .get()
    expect(sent).toHaveLength(1)
    const e = await rejection(
      c
        .query('Document_Y')
        .select('ValueType/NumberQualifiers/Digit' as never)
        .get(),
    )
    expect(e).toMatchObject({ segment: 'Digit', owner: 'NumberQualifiers' })
    expect(e.suggestions).toEqual(['Digits', 'FractionDigits'])
    const m = await rejection(
      c
        .query('Document_Y')
        .select('Метки/Нет' as never)
        .get(),
    )
    expect(m).toMatchObject({ segment: 'Метки', owner: 'Document_Y' })
    // A collection of primitives is no tabular part to expand.
    await rejection(
      c
        .query('Document_Y')
        .expand('Метки' as never)
        .get(),
    )
    // A mistyped segment before a complex value suggests the complex value.
    const t = await rejection(
      c
        .query('Document_Y')
        .select('ValueTyp/NumberQualifiers/Digits' as never)
        .get(),
    )
    expect(t.suggestions).toContain('ValueType')
  })

  it('an entry that is no string is checked as the URL builder writes it', async () => {
    const { c, sent } = client()
    const e = await rejection(
      c
        .query('Catalog_X')
        .select(new String('Cdoe') as never)
        .get(),
    )
    expect(e).toMatchObject({ segment: 'Cdoe' })
    expect(sent).toEqual([])
  })
})

describe('$orderby and $expand', () => {
  it('$orderby: an unknown field, and a name that is no field (`*`, a navigation)', async () => {
    const { c } = client()
    const e = await rejection(
      c
        .query('Catalog_X')
        .orderBy('Cde' as never)
        .get(),
    )
    expect(e).toMatchObject({ place: '$orderby', segment: 'Cde', owner: 'Catalog_X' })
    expect(e.suggestions).toContain('Code')
    await rejection(
      c
        .query('Catalog_X')
        .orderBy('*' as never)
        .get(),
    )
    await rejection(
      c
        .query('Catalog_X')
        .orderBy('Owner' as never)
        .get(),
    )
  })

  it('$orderby through a navigation', async () => {
    const { c, sent } = client()
    await c
      .query('Catalog_X')
      .orderBy('Owner/Description' as never)
      .expand('Owner')
      .get()
    expect(sent).toHaveLength(1)
  })

  it('count() sends no $orderby, so it checks none', async () => {
    const { c, sent } = client()
    await c
      .query('Catalog_X')
      .orderBy('Nope' as never)
      .count()
    expect(sent).toHaveLength(1)
    await rejection(
      c
        .query('Catalog_X')
        .select('Nope' as never)
        .count(),
    )
  })

  it('$expand: a navigation, a tabular part, a composite reference bare or with its type, `*`', async () => {
    const { c, sent } = client()
    await c.query('Catalog_X').expand('Owner').get()
    await c
      .query('Catalog_X')
      .expand('*' as never)
      .get()
    await c
      .query('Document_Y')
      .expand('Контрагент/Owner' as never)
      .get()
    await c
      .query('Document_Y')
      .expand('Договор', 'Договор/Catalog_X' as never)
      .get()
    await c.query('Document_Y').expand('Товары').get()
    expect(sent).toHaveLength(5)
  })

  it('$expand: a plain field is refused, with the navigations as similar names', async () => {
    const { c } = client()
    const e = await rejection(
      c
        .query('Catalog_X')
        .expand('Ownr' as never)
        .get(),
    )
    expect(e).toMatchObject({ place: '$expand', segment: 'Ownr' })
    expect(e.suggestions).toEqual(['Owner'])
    await rejection(c.query('Catalog_X').expand('Code').get())
  })
})

describe('the filter DSL', () => {
  it('a field the schema lacks is refused when the query is sent, not by filter()', async () => {
    const { c, sent } = client()
    const q = c.query<CatalogRow>('Catalog_X').filter((f) => f.Coode.eq('1'))
    const e = await rejection(q.get())
    expect(e).toMatchObject({
      place: 'filter',
      argument: 'filter',
      path: 'Coode',
      segment: 'Coode',
      owner: 'Catalog_X',
    })
    expect(e.suggestions).toContain('Code')
    expect(sent).toEqual([])
  })

  it('a path through a navigation', async () => {
    const { c } = client()
    const e = await rejection(
      c
        .query<CatalogRow>('Catalog_X')
        .filter((f) => f['Owner/Descriptio'].eq('x'))
        .get(),
    )
    expect(e).toMatchObject({ path: 'Owner/Descriptio', segment: 'Descriptio', owner: 'Catalog_Валюты' })
  })

  it('a lambda field is checked by its path through the tabular part', async () => {
    const { c, sent } = client()
    await c
      .query<DocRow>('Document_Y')
      .filter((f) => any(f.Товары, (t) => t.Количество.gt(1)))
      .get()
    expect(sent).toHaveLength(1)
    const e = await rejection(
      c
        .query<DocRow>('Document_Y')
        .filter((f) => any(f.Товары, (t) => t.Колчество.gt(1)))
        .get(),
    )
    expect(e).toMatchObject({ place: 'filter', path: 'Товары/Колчество', segment: 'Колчество' })
    expect(e.owner).toBe('Document_Y_Товары_RowType')
    expect(e.suggestions).toEqual(['Количество'])
  })

  it('the operand of any() must be a tabular part', async () => {
    const { c } = client()
    const e = await rejection(
      c
        .query<DocRow>('Document_Y')
        .filter((f) => any(f.Number, (t) => t.X.eq(1)))
        .get(),
    )
    expect(e).toMatchObject({ path: 'Number', segment: 'Number' })
    expect(e.message).toMatch(/no tabular part "Number"/)
    expect(e.suggestions).toEqual([])
  })

  it('a field read off the proxy and put in no expression is not checked (JSON.stringify(f) reads toJSON)', async () => {
    const { c, sent } = client()
    await c
      .query<CatalogRow>('Catalog_X')
      .filter((f) => {
        JSON.stringify(f)
        void f.Nope
        return f.Code.eq('1')
      })
      .get()
    expect(sent).toHaveLength(1)
  })

  it('the fields travel with the expression: reused by another query, or joined by and()', async () => {
    const { c, sent } = client()
    const q1 = c.query<CatalogRow>('Catalog_X').filter((f) => f.Coode.eq('1'))
    const kept = q1.state.filter
    if (kept === undefined) throw new Error('no filter')
    await c
      .query('Catalog_X')
      .filter(() => kept)
      .get()
      .catch(() => undefined)
    await rejection(q1.get())
    const joined = c.query<CatalogRow>('Catalog_X').filter((f) => and(kept, f.Code.eq('2')))
    expect((await rejection(joined.get())).segment).toBe('Coode')
    expect(sent).toEqual([])
  })

  it('a field the other side of a comparison uses is checked too', async () => {
    const { c } = client()
    const e = await rejection(
      c
        .query<CatalogRow>('Catalog_X')
        .filter((f) => f.Code.eq(f.Coode))
        .get(),
    )
    expect(e.segment).toBe('Coode')
  })

  it('a filter reused where its field is typed otherwise is refused — its literal was written for the other', async () => {
    const { c, sent } = client()
    const id = '818ed18b-76c9-11e4-8918-003048663bbb'
    const kept = c.query<{ Метка: string }>('Catalog_X').filter((f) => f.Метка.eq(id)).state.filter
    if (kept === undefined) throw new Error('no filter')
    const e = await c
      .query('Document_Y')
      .filter(() => kept)
      .get()
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect(e).toMatchObject({ argument: 'filter', received: 'Метка' })
    // A builder with no schema wrote it by the value's JS type: reused where the field is a GUID, refused too.
    const loose = new QueryBuilder<{ Метка: string }>('Document_Y', 'Europe/Moscow').filter((f) => f.Метка.eq(id)).state
      .filter
    if (loose === undefined) throw new Error('no filter')
    await expect(
      c
        .query('Document_Y')
        .filter(() => loose)
        .get(),
    ).rejects.toMatchObject({ argument: 'filter' })
    // …and its typo is found as well.
    const typo = new QueryBuilder<{ Меткаа: string }>('Document_Y', 'Europe/Moscow').filter((f) => f.Меткаа.eq('x'))
      .state.filter
    if (typo === undefined) throw new Error('no filter')
    await rejection(
      c
        .query('Document_Y')
        .filter(() => typo)
        .get(),
    )
    expect(sent).toEqual([])
  })

  it('raw() is not checked', async () => {
    const { c, sent } = client()
    await c
      .query('Catalog_X')
      .filter(() => raw('Nope eq 1'))
      .get()
    expect(sent).toHaveLength(1)
  })

  it('a later filter() replaces the fields of the one before', async () => {
    const { c, sent } = client()
    await c
      .query<CatalogRow>('Catalog_X')
      .filter((f) => f.Nope.eq(1))
      .filter((f) => f.Code.eq('1'))
      .get()
    expect(sent).toHaveLength(1)
  })

  it('stream() checks before its first page, raw() before its request', async () => {
    const { c, sent } = client()
    const q = c.query<CatalogRow>('Catalog_X').filter((f) => f.Nope.eq(1))
    await rejection(q.stream().next())
    await rejection(q.raw())
    expect(sent).toEqual([])
  })
})

describe('virtual tables of a register', () => {
  it('select and orderBy are checked by the table’s rows; Condition and filter are not', async () => {
    const { c, sent } = client()
    await c.register('AccumulationRegister_X').balance(
      { Condition: "Nope eq 'x'" },
      {
        select: ['Номенклатура_Key', 'КоличествоBalance'],
        orderBy: [{ field: 'КоличествоBalance' }],
        filter: 'Nope eq 1',
      },
    )
    expect(sent).toHaveLength(1)
    const e = await rejection(c.register('AccumulationRegister_X').balance({}, { select: ['КоличествоBalanse'] }))
    expect(e).toMatchObject({
      place: '$select',
      entitySet: 'AccumulationRegister_X/Balance',
      owner: 'AccumulationRegister_X_Balance',
    })
    expect(e.suggestions).toEqual(['КоличествоBalance'])
    const o = await rejection(
      c.register('AccumulationRegister_X').balance({}, { orderBy: [{ field: 'Количество' }], count: true }),
    )
    expect(o).toMatchObject({ place: '$orderby', segment: 'Количество' })
    expect(sent).toHaveLength(1)
  })
})

describe('similarNames', () => {
  it('case and ё first, then by edit distance, then by holding the name — at most five', () => {
    expect(similarNames('наименование', ['Наименование', 'НаименованиеПолное'])).toEqual([
      'Наименование',
      'НаименованиеПолное',
    ])
    expect(similarNames('Пометка', ['Пометкa', 'ПометкаУдаления'])).toEqual(['Пометкa', 'ПометкаУдаления'])
    expect(similarNames('Ёмкость', ['Емкость'])).toEqual(['Емкость'])
    expect(similarNames('Cdoe', ['Code', 'Codes', 'Description'])).toEqual(['Code'])
    expect(similarNames('abc', ['xyz', 'abcdef'])).toEqual([])
    expect(similarNames('Name', ['Name1', 'Name2', 'Name3', 'Name4', 'Name5', 'Name6'])).toHaveLength(5)
  })

  it('with tails, an entity set by the name after its kind', () => {
    expect(similarNames('Валюты', ['Catalog_Валюты', 'Catalog_Банки'], true)).toEqual(['Catalog_Валюты'])
    expect(similarNames('Справочник_Валюты', ['Catalog_Валюты'], true)).toEqual(['Catalog_Валюты'])
    expect(similarNames('Валюты', ['Catalog_Валюты'], false)).toEqual(['Catalog_Валюты'])
  })

  it('over the thousands of a real base it keeps to the closest: a typo of a set among every set of УТ 11.5', () => {
    // No time bound — a shared runner under coverage makes any one flaky. Measured without coverage on the УТ
    // snapshot (3 841 sets, 5 371 types): 3–5 ms per error, computed only for an error.
    const edmx = readFileSync(new URL('../../../../snapshots/trade_v11.5.xml', import.meta.url), 'utf8')
    const sets = [...edmx.matchAll(/<EntitySet Name="([^"]+)"/g)].map((m) => m[1] as string)
    expect(sets.length).toBeGreaterThan(3000)
    expect(similarNames('Catalog_Номенклатураа', sets, true)).toEqual(['Catalog_Номенклатура'])
    expect(similarNames('Document_РеализацияТоваровУслугг', sets, true)[0]).toBe('Document_РеализацияТоваровУслуг')
    expect(similarNames('Номенклатура', sets, true)[0]).toBe('Catalog_Номенклатура')
  })
})
