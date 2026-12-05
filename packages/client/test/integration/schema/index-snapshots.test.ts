import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildMetadataIndexFromModel as buildMetadataIndex, parseEdmx } from '@1c-odata/client/internal'
import { describe, expect, it } from 'vitest'

// `buildMetadataIndex` over the full УТ 11.5 and БП 3.0 snapshots: every virtual table, every navigation and every
// virtual table row's navigations of the real EDMX land in the index — what the synthetic EDMX of the unit tests
// cannot show at this scale.

const here = dirname(fileURLToPath(import.meta.url))
const snapshotsDir = resolve(here, '../../../../../snapshots')

const FIXTURES = ['trade_v11.5.xml', 'bp_v3.0.xml'] as const

describe('integration: buildMetadataIndex over the real EDMX snapshots', () => {
  for (const file of FIXTURES) {
    describe(file, () => {
      // Read + parse once per fixture — XML is up to 16 MB.
      const model = parseEdmx(readFileSync(resolve(snapshotsDir, file), 'utf8'))

      // Virtual tables (#300): every bindable FunctionImport of the snapshot returning `Collection(<ns>.T)` lands
      // in the index under its set, as T — `SliceLast` / `SliceFirst` the set's own type, the others
      // `<type>_Balance`, `_Turnover`, … as 1С declares them.
      it('records the row type of every virtual table of the snapshot', () => {
        const built = buildMetadataIndex(model)
        const prefix = `${model.schemaNamespace}.`
        let declared = 0
        for (const fi of model.entityContainer.functionImports) {
          const rows = /^Collection\((.+)\)$/.exec(fi.returnType ?? '')?.[1]
          if (fi.isBindable !== true || fi.httpMethod !== 'GET' || fi.entitySetPath === undefined || rows === undefined)
            continue
          declared++
          expect(built.functions?.[fi.entitySetPath]?.[fi.name]).toEqual({ type: rows.slice(prefix.length) })
          if (fi.name === 'SliceLast' || fi.name === 'SliceFirst') {
            expect(rows.slice(prefix.length)).toBe(built.entitySetToType[fi.entitySetPath])
          }
        }
        expect(declared).toBeGreaterThan(1500)
        const recorded = Object.values(built.functions ?? {}).reduce((n, fns) => n + Object.keys(fns).length, 0)
        expect(recorded).toBe(declared)
      }, 120_000)

      // Keys (#375): every EntityType's `<Key>` lands in its schema as the EDMX declares it, each name a property of
      // it; every set's type has one; no ComplexType (a tabular part's row, a virtual table's row) does.
      it('records the key of every EntityType, every set keyed, no ComplexType', () => {
        const built = buildMetadataIndex(model)
        for (const t of model.entityTypes) expectTypeKey(built, t)
        const sets = Object.entries(built.entitySetToType)
        expect(sets.length).toBeGreaterThan(500)
        for (const [set, type] of sets) expectSetKey(built, set, type)
        for (const c of model.complexTypes) expect(built.schemas[c.name], c.name).not.toHaveProperty('key')
      }, 120_000)

      // Navigations (#283): every one of the snapshot's NavigationProperties resolves in 1С's EDMX, so each
      // lands in the index — as its target's local name, never `collection` (1С declares every end `0..1`).
      it('records every NavigationProperty of the snapshot, a single entity each', () => {
        const built = buildMetadataIndex(model)
        const prefix = `${model.schemaNamespace}.`
        let declared = 0
        let recorded = 0
        for (const t of model.entityTypes) {
          const navigation = built.schemas[t.name]?.navigation ?? {}
          declared += t.navigationProperties.length
          recorded += Object.keys(navigation).length
          for (const np of t.navigationProperties) {
            expect(navigation[np.name]).toEqual({ type: np.resolvedTargetType?.slice(prefix.length) })
          }
        }
        expect(declared).toBeGreaterThan(5000)
        expect(recorded).toBe(declared)
      }, 120_000)

      // Virtual table rows (#318): a ComplexType row carries `<X>_Key` only; it gets the navigation `<X>` its
      // register's `<type>_RecordType` declares, or the pair `<X>Dr` / `<X>Cr` it declares with one target (#330)
      // — every such `_Key` of the snapshot, and nothing else — and an accounting register's `Turnovers` row's
      // correspondence the target of its dimension (#370). Measured: 1012 on УТ 11.5 (every `_Key` of every row), 424 on БП 3.0 (`Account` /
      // `Валюта` / `Подразделение` of `Хозрасчетный`'s `_Balance`, `_Turnover`, `_BalanceAndTurnover` among them, and
      // `BalancedAccount` / `ВалютаBalanced` / `ПодразделениеBalanced` of its `_Turnover`; `Type`,
      // `ExtDimensionType…` and a `_Key` whose record type has no navigation get none).
      it('gives each virtual table row the navigations of its register record type', () => {
        const built = buildMetadataIndex(model)
        const complex = new Set(model.complexTypes.map((c) => c.name))
        // Per row type, the navigations each register returning it would give it; two different → none.
        const expected = new Map<string, Record<string, unknown> | null>()
        for (const [set, fns] of Object.entries(built.functions ?? {})) {
          const record = built.schemas[`${built.entitySetToType[set]}_RecordType`]
          const declared = record?.navigation ?? {}
          for (const [fn, { type }] of Object.entries(fns)) {
            if (!complex.has(type)) continue
            const row = built.schemas[type]?.properties ?? {}
            const navigation: Record<string, unknown> = {}
            for (const name of Object.keys(row)) {
              const base = name.endsWith('_Key') ? name.slice(0, -'_Key'.length) : undefined
              if (base === undefined || Object.hasOwn(row, base)) continue
              const [dr, cr] = [declared[`${base}Dr`], declared[`${base}Cr`]]
              if (Object.hasOwn(declared, base)) navigation[base] = declared[base]
              else if (
                !Object.hasOwn(record?.properties ?? {}, name) &&
                dr !== undefined &&
                cr !== undefined &&
                JSON.stringify(dr) === JSON.stringify(cr)
              )
                navigation[base] = dr
            }
            // The correspondence of an accounting register's `Turnovers` row (#370): `BalancedAccount` ← `Account`,
            // `<X>Balanced` ← `<X>`.
            const turnovers = set.startsWith('AccountingRegister_') && fn === 'Turnovers'
            for (const [name, prop] of turnovers ? Object.entries(row) : []) {
              if (!name.endsWith('_Key') || (prop as { type: string }).type !== 'Edm.Guid') continue
              const base = name.slice(0, -'_Key'.length)
              if (Object.hasOwn(row, base) || Object.hasOwn(navigation, base)) continue
              const dimension =
                base === 'BalancedAccount'
                  ? 'Account'
                  : base.endsWith('Balanced') && base.length > 'Balanced'.length
                    ? base.slice(0, -'Balanced'.length)
                    : undefined
              if (dimension !== undefined && Object.hasOwn(navigation, dimension))
                navigation[base] = navigation[dimension]
            }
            const before = expected.get(type)
            expected.set(
              type,
              before === undefined || JSON.stringify(before) === JSON.stringify(navigation) ? navigation : null,
            )
          }
        }
        let recorded = 0
        for (const [type, navigation] of expected) {
          const actual = built.schemas[type]?.navigation
          if (navigation === null || Object.keys(navigation).length === 0) expect(actual, type).toBeUndefined()
          else expect(actual, type).toEqual(navigation)
          recorded += Object.keys(actual ?? {}).length
        }
        // Pinned from the snapshots: the rule's own measure, not a copy of it.
        expect(recorded).toBe(file === 'trade_v11.5.xml' ? 1012 : 424)
        if (file === 'trade_v11.5.xml') {
          expect(built.schemas.AccumulationRegister_ТоварыНаСкладах_Balance?.navigation).toMatchObject({
            Номенклатура: { type: 'Catalog_Номенклатура' },
            Склад: { type: 'Catalog_Склады' },
          })
        } else {
          // An accounting register: `Организация` is declared as is; `Account` / `Валюта` / `Подразделение` come from
          // their Dr/Cr pairs (#330) — checked live (GET only): БП 3.0 `Хозрасчетный/Balance()?$expand=Account,Валюта`
          // sends both entities. The `_Turnover` row's correspondence gets the target of its dimension (#370) —
          // checked live: `Хозрасчетный/Turnovers(…)?$expand=*` sends `BalancedAccount`, `ВалютаBalanced`, …
          expect(built.schemas.AccountingRegister_Хозрасчетный_Balance?.navigation).toEqual({
            Account: { type: 'ChartOfAccounts_Хозрасчетный' },
            Организация: { type: 'Catalog_Организации' },
            Валюта: { type: 'Catalog_Валюты' },
            Подразделение: { type: 'Catalog_ПодразделенияОрганизаций' },
          })
          expect(built.schemas.AccountingRegister_Хозрасчетный_Turnover?.navigation).toMatchObject({
            BalancedAccount: { type: 'ChartOfAccounts_Хозрасчетный' },
            ВалютаBalanced: { type: 'Catalog_Валюты' },
            ПодразделениеBalanced: { type: 'Catalog_ПодразделенияОрганизаций' },
          })
          // A subconto type is linked to no row by the EDMX: none (#370).
          expect(built.schemas.AccountingRegister_Хозрасчетный_ExtDimensions?.navigation).toBeUndefined()
        }
        // No other ComplexType gets one.
        for (const c of model.complexTypes) {
          if (!expected.has(c.name)) expect(built.schemas[c.name]?.navigation, c.name).toBeUndefined()
        }
      }, 120_000)
    })
  }
})

/**
 * The key of `set`'s type, as 1С declares it: an object (a catalog, a document, …) keyed by its reference, its
 * tabular part's set by it and the line; a register subordinate to a recorder read as record sets keyed by the
 * recorder — `Recorder` and its `Recorder_Type`, or `Recorder_Key` where one document type records it — an
 * accumulation register's records by it and the line, an information register's by it, the period and the
 * dimensions.
 */
function expectSetKey(built: ReturnType<typeof buildMetadataIndex>, set: string, type: string): void {
  const schema = built.schemas[type]
  const key = schema?.key
  expect(key?.length, set).toBeGreaterThan(0)
  const props = schema?.properties ?? {}
  if (Object.hasOwn(props, 'Ref_Key')) {
    expect(key, set).toEqual(Object.hasOwn(props, 'LineNumber') ? ['Ref_Key', 'LineNumber'] : ['Ref_Key'])
  }
  if (!Object.hasOwn(props, 'RecordSet')) return
  expect([['Recorder', 'Recorder_Type'], ['Recorder_Key']], set).toContainEqual(key)
  if (set.startsWith('AccumulationRegister_'))
    expect(built.schemas[`${type}_RecordType`]?.key, set).toContain('LineNumber')
}

/** An EntityType's schema carries its `<Key>` as declared, each name a property of it. */
function expectTypeKey(built: ReturnType<typeof buildMetadataIndex>, t: { name: string; key: string[] }): void {
  const schema = built.schemas[t.name]
  if (schema === undefined) return
  expect(schema.key, t.name).toEqual(t.key)
  for (const k of t.key) expect(Object.hasOwn(schema.properties, k), `${t.name}.${k}`).toBe(true)
}
