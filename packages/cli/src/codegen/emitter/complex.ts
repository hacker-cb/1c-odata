import type { DateMode, Int64Mode } from '@1c-odata/client'
import type { EdmxComplexType } from '@1c-odata/metadata'
import { compareCyrillic } from '../util.js'
import { applyNullable, mapEdmxTypeToTs } from './type-mapper.js'

/**
 * One navigation field of a row type: `<name>?: <target> | null`, as an EntityType's navigation property —
 * `<target>[]` for a `collection`, `unknown` without a `target` (no entity file declares that type).
 */
export interface RowNavigationField {
  name: string
  target: string | undefined
  collection: boolean
}

export interface ComplexEmitInput {
  types: EdmxComplexType[]
  /**
   * Per type name, the navigation fields to declare after its properties — a register virtual table row's (#332),
   * from the index's `EntitySchema.navigation`.
   */
  navigation?: ReadonlyMap<string, readonly RowNavigationField[]>
  schemaNamespace: string
  int64Mode: Int64Mode
  dateMode: DateMode
}

/**
 * Emit `complex-types.ts` — one file holding all standalone ComplexTypes
 * (TypeDescription, NumberQualifiers, …). `_RowType` ComplexTypes are NOT
 * passed in here — those are emitted as nested tabulars in the parent entity
 * file by the coordinator (see Task 19).
 *
 * A row type with `navigation` declares each as `<name>?: <target> | null`, the target imported from the
 * connection-root `index.ts` as an entity file imports it — what an `$expand` of the row brings
 * (`query<AccumulationRegister_X_Balance>('…/Balance()').expand('Номенклатура')`).
 */
export function emitComplexTypesFile(input: ComplexEmitInput): string {
  if (input.types.length === 0) return 'export {}\n'

  const importsFromCore = new Set<string>()
  const importsLocal = new Set<string>()
  const blocks: string[] = []
  for (const ct of input.types) {
    const lines: string[] = [`export interface ${ct.name} {`]
    for (const p of ct.properties) {
      const ts = mapEdmxTypeToTs(p.type, {
        schemaNamespace: input.schemaNamespace,
        int64Mode: input.int64Mode,
        dateMode: input.dateMode,
      })
      // Tokenize the TS type expression — strip array brackets, split on union/intersection,
      // and only add the `Guid` import when it appears as a discrete token. Substring matching
      // would false-positive on custom symbols like `MyGuidWrapper`.
      const tokens = ts
        .replace(/\[\]/g, '')
        .split(/\s*[|&]\s*/)
        .map((t) => t.trim())
      if (tokens.includes('Guid')) importsFromCore.add('Guid')

      // Scalar Edm.DateTime only — `Collection(Edm.DateTime)` 0 occurrences empirically
      // (see entity.ts for full rationale).
      const isDateTimeAuto = input.dateMode === 'date' && p.type === 'Edm.DateTime'

      if (p.maxLength !== undefined) {
        lines.push('  /**')
        lines.push(`   * @maxLength ${p.maxLength}`)
        lines.push('   */')
      }

      const optional = p.nullable || isDateTimeAuto ? '?' : ''
      const tsTyped = isDateTimeAuto ? `${ts} | null` : applyNullable(ts, p.nullable)
      lines.push(`  ${p.name}${optional}: ${tsTyped}`)
    }
    // Always `| null`, as on an EntityType: for an empty reference 1С sends `null` under the expanded name.
    for (const nav of input.navigation?.get(ct.name) ?? []) {
      if (nav.target === undefined) {
        lines.push(`  ${nav.name}?: unknown`)
        continue
      }
      importsLocal.add(nav.target)
      lines.push(`  ${nav.name}?: ${nav.collection ? `${nav.target}[]` : `${nav.target} | null`}`)
    }
    lines.push('}')
    blocks.push(lines.join('\n'))
  }

  const head: string[] = []
  if (importsFromCore.size > 0)
    head.push(`import type { ${[...importsFromCore].sort().join(', ')} } from '@1c-odata/client'`)
  if (importsLocal.size > 0) {
    head.push(`import type { ${[...importsLocal].sort(compareCyrillic).join(', ')} } from './index.js'`)
  }
  return `${head.length > 0 ? `${head.join('\n')}\n\n` : ''}${blocks.join('\n\n')}\n`
}
