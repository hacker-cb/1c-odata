import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DataShape, MetadataIndex } from '@1c-odata/client'
import { buildMetadataIndex, parseEdmx } from '@1c-odata/metadata'
import { describe, expect, it } from 'vitest'
import { generate } from '../../../src/codegen/index.js'
import { buildNameFilter } from '../../../src/codegen/name-filter.js'

// Pins the "single source of truth" invariant: the runtime-facing sections of
// the codegen-emitted `__metadata.json` must be EXACTLY what
// `buildMetadataIndex` produces for the same model — codegen only adds
// CLI-only debug sections (counts, closure stats, input hashes) around it.
// If this test fails, runtime consumers (fetched $metadata) and codegen
// consumers (__metadata.json file) would disagree on the schema.

const here = dirname(fileURLToPath(import.meta.url))
const snapshotsDir = resolve(here, '../../../../../snapshots')

const FIXTURES = ['trade_v11.5.xml', 'bp_v3.0.xml'] as const

const SHAPES: DataShape[] = [
  {}, // defaults: int64Mode 'number', dateMode 'date'
  { int64Mode: 'bigint' }, // partial — dateMode must resolve to its default on both paths
  { int64Mode: 'bigint', dateMode: 'string' },
]

describe('integration: __metadata.json ≡ buildMetadataIndex (single source of truth)', () => {
  for (const file of FIXTURES) {
    describe(file, () => {
      // Read + parse once per fixture — XML is up to 16 MB.
      const xml = readFileSync(resolve(snapshotsDir, file), 'utf8')
      const model = parseEdmx(xml)

      for (const shape of SHAPES) {
        it(`runtime sections match for shape ${JSON.stringify(shape)}`, () => {
          const emitted = JSON.parse(generate({ metadata: xml, ...shape }).files.get('__metadata.json')!) as Record<
            string,
            unknown
          >
          const built: MetadataIndex = buildMetadataIndex(model, { shape })

          expect(emitted.schemaNamespace).toEqual(built.schemaNamespace)
          expect(emitted.schemas).toEqual(built.schemas)
          expect(emitted.entitySetToType).toEqual(built.entitySetToType)
          expect(emitted.enums).toEqual(built.enums)
          expect(emitted.shape).toEqual(built.shape)
          expect(emitted.functions).toEqual(built.functions)
          // `functions` goes last — every other key of `__metadata.json` keeps its place.
          expect(Object.keys(emitted).at(-1)).toBe('functions')
        }, 120_000)
      }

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

      // #317: the types a function's return type names through its properties are in the closure too —
      // `PointInTime`, a property of `…_ExtDimensions` that `AccountingRegister_Хозрасчетный`'s functions return.
      if (file === 'bp_v3.0.xml') {
        it('an include closure holds the types of the properties of a function return type', () => {
          const include = ['AccountingRegister_Хозрасчетный']
          const emitted = JSON.parse(generate({ metadata: xml, include }).files.get('__metadata.json')!) as Record<
            string,
            unknown
          >
          const built = buildMetadataIndex(model, { filter: buildNameFilter({ include }) })
          expect(built.schemas).toHaveProperty('AccountingRegister_Хозрасчетный_ExtDimensions')
          expect(built.schemas).toHaveProperty('PointInTime')
          expect(emitted.schemas).toEqual(built.schemas)
          expect(emitted.functions).toEqual(built.functions)
        }, 120_000)
      }

      // Virtual table rows (#318): a ComplexType row carries `<X>_Key` only; it gets the navigation `<X>` its
      // register's `<type>_RecordType` declares — every such `_Key` of the snapshot, and nothing else. Measured:
      // 1012 on УТ 11.5 (every `_Key` of every row), 412 on БП 3.0 (an accounting register's Dr/Cr-split
      // `Account` / `Валюта` / … and a `_Key` whose record type has no navigation get none).
      it('gives each virtual table row the navigations of its register record type', () => {
        const built = buildMetadataIndex(model)
        const complex = new Set(model.complexTypes.map((c) => c.name))
        const expected = new Map<string, Record<string, unknown>>()
        for (const [set, fns] of Object.entries(built.functions ?? {})) {
          const declared = built.schemas[`${built.entitySetToType[set]}_RecordType`]?.navigation ?? {}
          for (const { type } of Object.values(fns)) {
            if (!complex.has(type)) continue
            const row = built.schemas[type]?.properties ?? {}
            const navigation: Record<string, unknown> = {}
            for (const name of Object.keys(row)) {
              const base = name.endsWith('_Key') ? name.slice(0, -4) : undefined
              if (base !== undefined && declared[base] !== undefined && row[base] === undefined)
                navigation[base] = declared[base]
            }
            expected.set(type, navigation)
          }
        }
        let recorded = 0
        for (const [type, navigation] of expected) {
          expect(built.schemas[type]?.navigation ?? {}, type).toEqual(navigation)
          recorded += Object.keys(navigation).length
        }
        expect(recorded).toBe(file === 'trade_v11.5.xml' ? 1012 : 412)
        // No other ComplexType gets one.
        for (const c of model.complexTypes) {
          if (!expected.has(c.name)) expect(built.schemas[c.name]?.navigation, c.name).toBeUndefined()
        }
      }, 120_000)

      // With `include`, the emitted `__metadata.json` must be narrowed to the
      // SAME dependency closure as the generated `.ts` — i.e. exactly what
      // `buildMetadataIndex(model, { filter })` produces for the same filter,
      // matching `fetchMetadataIndex(conn, { filter })`. Pins the include-path
      // half of the single-source-of-truth invariant (the loop above only
      // covers the unfiltered full-base path).
      it('narrows __metadata.json to the include closure (matches buildMetadataIndex filter)', () => {
        const include = ['Catalog_*']
        const filter = buildNameFilter({ include })
        const emitted = JSON.parse(generate({ metadata: xml, include }).files.get('__metadata.json')!) as Record<
          string,
          unknown
        >
        const built: MetadataIndex = buildMetadataIndex(model, { filter })

        expect(emitted.schemas).toEqual(built.schemas)
        expect(emitted.entitySetToType).toEqual(built.entitySetToType)
        expect(emitted.functions).toEqual(built.functions)
        // Narrowing actually happened — the closure is far smaller than the base.
        const full = buildMetadataIndex(model)
        expect(Object.keys(built.schemas).length).toBeLessThan(Object.keys(full.schemas).length)
        expect(Object.keys(built.entitySetToType).length).toBeLessThan(Object.keys(full.entitySetToType).length)
      }, 120_000)
    })
  }
})
