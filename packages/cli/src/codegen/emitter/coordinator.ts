import { type DataShape, DEFAULT_SHAPE, type MetadataIndex } from '@1c-odata/client'
import {
  buildMetadataIndex,
  classifyEntity,
  computeClosure,
  type EdmxComplexType,
  type EdmxEntityType,
  KIND_ORDER,
  KIND_TO_FOLDER,
  type Kind,
  linkTabularParts,
  MetadataError,
  parseEdmx,
  tailName,
} from '@1c-odata/metadata'
import { assertIdentifierNames } from '../name-check.js'
import { buildNameFilter } from '../name-filter.js'
import { normalizeModel } from '../normalize.js'
import { emitComplexTypesFile, type RowNavigationField } from './complex.js'
import { emitConnectionClientFile } from './connection-client.js'
import { emitConstantFile } from './constant.js'
import { emitEntityFile } from './entity.js'
import { emitEnumsFile } from './enums.js'
import { emitFunctionImportsFile } from './function-import.js'
import { emitKindIndex, emitMasterIndex } from './index-emitter.js'

export interface GenerateOptions extends DataShape {
  /** Whitelist of entity-type names. Globs supported. Closure auto-expands. */
  include?: string[]
  /**
   * Emit ONLY `__metadata.json` — skip all TypeScript files. For consumers
   * that want a pinned runtime schema (validateOnWrite, date/Int64 parsing)
   * without generated types and without fetching `$metadata` at startup.
   *
   * Controls what is EMITTED, not a cleaner: like every generate run, files
   * from previous runs are overwritten but never deleted. Switching an
   * already fully-generated connection to metadata-only refreshes
   * `__metadata.json` and leaves the existing TypeScript untouched (it may
   * go stale until the next full run).
   */
  metadataOnly?: boolean
}

export interface GenerateInput extends GenerateOptions {
  metadata: string
  /**
   * Per-connection input fingerprint embedded verbatim in `__metadata.json`.
   * Computed by the CLI orchestrator (`runGenerate`) and threaded through
   * unchanged. Codegen does not interpret it; it only embeds it.
   */
  inputs?: {
    metadata: string
    options: string
    cliVersion: string
  }
}

export interface GenerateResult {
  files: Map<string, string>
}

/**
 * Generate TypeScript files from a 1C OData EDMX XML string. Pure — no I/O.
 *
 * Output layout (Map keys are POSIX paths relative to the connection root):
 *   <kind-folder>/<TailName>.ts        — one per header entity (Ref_Key-only key)
 *   <kind-folder>/index.ts             — re-exports for the folder (always present)
 *   complex-types.ts                   — if any standalone ComplexTypes
 *   function-imports.ts                — if any FunctionImports
 *   index.ts                           — master re-export
 *   __metadata.json                    — normalized index for debugging
 */
export function generate(input: GenerateInput): GenerateResult {
  if (typeof input.metadata !== 'string') throw new TypeError('metadata must be a string')

  const model = parseEdmx(input.metadata)
  // Names go into file paths and TS source as they are: refuse any that is not a 1С identifier (#338).
  assertIdentifierNames(model)
  const filter = buildNameFilter({
    ...(input.include !== undefined ? { include: input.include } : {}),
  })

  const opts = {
    int64Mode: input.int64Mode ?? DEFAULT_SHAPE.int64Mode,
    dateMode: input.dateMode ?? DEFAULT_SHAPE.dateMode,
  }

  const files = new Map<string, string>()

  // 1. Group entities by kind + filter by name (using dependency closure)
  const closure = computeClosure(model, filter)
  const kept = model.entityTypes.filter((e) => closure.entities.has(e.name))

  // 2. Link tabular parts to their headers
  const { headerToTabulars, tabularToHeader } = linkTabularParts(kept)
  const keptByName = new Map(kept.map((e) => [e.name, e]))

  // The runtime index — built once, for `__metadata.json` and for the navigation fields of the virtual table row
  // types in `complex-types.ts` (#332), so the two say the same. Shape: the resolved values, never a conditional
  // spread — without them a user with no explicit shape gets an index lacking the field, the runtime parser sees
  // undefined and converts nothing, while the generated TS says 'number' (default applied here): the type contract
  // broken. Narrowed to the SAME closure as the emitted `.ts` ONLY for an `include` run: with no include the filter
  // matches everything, so the narrowed index is byte-identical to the unfiltered build — skip the filter to avoid a
  // redundant full-model closure walk on the common path.
  const shape: DataShape = {
    int64Mode: opts.int64Mode,
    dateMode: opts.dateMode,
  }
  const indexFilter = input.include !== undefined && input.include.length > 0 ? filter : undefined
  const index = buildMetadataIndex(model, { shape, ...(indexFilter !== undefined ? { filter: indexFilter } : {}) })

  // 3. Emit each header entity (or constant) → one file.
  // In metadata-only mode the loop still runs for headerCountsByKind (the
  // counts feed __metadata.json's debug section), but emits nothing.
  const populatedKinds = new Set<Kind>()
  // Every interface an entity file declares — its header and tabular parts — that a row's navigation may point at.
  const emittedEntities = new Set<string>()
  const headerCountsByKind: Record<Kind, number> = Object.fromEntries(KIND_ORDER.map((k) => [k, 0])) as Record<
    Kind,
    number
  >
  for (const e of kept) {
    if (tabularToHeader.has(e.name)) continue // emitted as nested in parent
    const kind = classifyEntity(e.name)
    if (!kind) continue
    headerCountsByKind[kind] += 1
    if (input.metadataOnly === true) continue
    const folder = KIND_TO_FOLDER[kind]
    const fileName = tailName(e.name)
    // `<kind>/index.ts` is the folder's re-export file: an entity of that name (in any case — one file on macOS and
    // Windows) would be overwritten by it, silently. 1С names none so; refuse rather than lose it.
    if (fileName.toLowerCase() === 'index') {
      throw new MetadataError(
        `${e.name}: its file would be ${folder}/${fileName}.ts, the folder's index — refusing to generate`,
      )
    }
    let body: string
    if (kind === 'constant') {
      body = emitConstantFile({
        entity: e,
        schemaNamespace: model.schemaNamespace,
        int64Mode: opts.int64Mode,
        dateMode: opts.dateMode,
      })
    } else {
      const tabularNames = headerToTabulars.get(e.name) ?? []
      const tabulars = tabularNames.map((n) => keptByName.get(n)).filter((t): t is EdmxEntityType => t !== undefined)
      body = emitEntityFile({
        header: e,
        tabulars,
        schemaNamespace: model.schemaNamespace,
        int64Mode: opts.int64Mode,
        dateMode: opts.dateMode,
      })
    }
    files.set(`${folder}/${fileName}.ts`, body)
    populatedKinds.add(kind)
    emittedEntities.add(e.name)
    for (const t of headerToTabulars.get(e.name) ?? []) if (keptByName.has(t)) emittedEntities.add(t)
  }

  // Steps 4–7 are TypeScript emission — skipped entirely in metadata-only mode.
  if (input.metadataOnly !== true) {
    // 4. Per-kind index.ts (always emit all 14 — empty ones get `export {}`)
    for (const kind of KIND_ORDER) {
      const folder = KIND_TO_FOLDER[kind]
      const tails: string[] = []
      for (const [path] of files) {
        const prefix = `${folder}/`
        if (!path.startsWith(prefix)) continue
        if (path === `${prefix}index.ts`) continue
        const tail = path.slice(prefix.length).replace(/\.ts$/, '')
        tails.push(tail)
      }
      files.set(`${folder}/index.ts`, emitKindIndex(tails))
    }

    // 5. Standalone ComplexTypes (skip _RowType — those are emitted nested)
    const standaloneComplex = filterStandaloneComplexTypes(
      model.complexTypes.filter((ct) => closure.complexTypes.has(ct.name)),
      tabularToHeader,
    )
    if (standaloneComplex.length > 0) {
      files.set(
        'complex-types.ts',
        emitComplexTypesFile({
          types: standaloneComplex,
          navigation: rowNavigationFields(standaloneComplex, index, emittedEntities),
          schemaNamespace: model.schemaNamespace,
          int64Mode: opts.int64Mode,
          dateMode: opts.dateMode,
        }),
      )
    }

    // 6. FunctionImports (from closure — bound to kept EntitySets)
    const filteredFis = closure.functionImports
    if (filteredFis.length > 0) {
      files.set(
        'function-imports.ts',
        emitFunctionImportsFile({
          fis: filteredFis,
          schemaNamespace: model.schemaNamespace,
          int64Mode: opts.int64Mode,
          dateMode: opts.dateMode,
        }),
      )
    }

    // 6b. Enums (one file with all EDMX-declared enums)
    const enumsToEmit = model.enumTypes
    let hasEnums = false
    if (enumsToEmit.length > 0) {
      const enumsResult = emitEnumsFile(enumsToEmit)
      for (const w of enumsResult.warnings) {
        process.stderr.write(`@1c-odata/cli: ${w}\n`)
      }
      files.set('enums.ts', enumsResult.code)
      hasEnums = true
    }

    // 7. Master index.ts + connection client
    files.set(
      'index.ts',
      emitMasterIndex({
        populatedKinds: KIND_ORDER.filter((k) => populatedKinds.has(k)).map((k) => KIND_TO_FOLDER[k]),
        hasComplexTypes: standaloneComplex.length > 0,
        hasFunctionImports: filteredFis.length > 0,
        hasEnums,
      }),
    )
    files.set('client.ts', emitConnectionClientFile(filteredFis.length > 0))
  }

  // 8. __metadata.json — emitted in BOTH modes.
  files.set('__metadata.json', normalizeModel(model, index, headerCountsByKind, closure, input.inputs))

  return { files }
}

/**
 * The navigation fields of each row type among `types` — a register's virtual table row (`<Reg>_Balance`, …): 1С
 * declares a ComplexType without navigation properties, and the index gives the row the navigations an `$expand`
 * of it follows (`EntitySchema.navigation`, #318 / #330), the source the runtime parses the expanded entity by
 * (#332): every one, its target the interface an entity file declares — `undefined` where no entity file declares
 * it, as an entity's navigation to an unresolved type — and `collection` as the index records it. None for a type
 * the index gives none.
 */
function rowNavigationFields(
  types: readonly EdmxComplexType[],
  index: MetadataIndex,
  emitted: ReadonlySet<string>,
): Map<string, RowNavigationField[]> {
  const fields = new Map<string, RowNavigationField[]>()
  for (const ct of types) {
    const navigation = Object.hasOwn(index.schemas, ct.name) ? index.schemas[ct.name]?.navigation : undefined
    const own = Object.entries(navigation ?? {}).map(([name, nav]) => ({
      name,
      target: emitted.has(nav.type) ? nav.type : undefined,
      collection: nav.collection === true,
    }))
    if (own.length > 0) fields.set(ct.name, own)
  }
  return fields
}

/**
 * Drop ComplexTypes that are tabular `_RowType` companions of a tabular
 * EntityType — those are emitted as nested interfaces inside the parent
 * header entity file. Information registers also have an `_RowType`
 * ComplexType, but the matching entity is the HEADER (single-key), not a
 * tabular child — those should be kept in `complex-types.ts` so the header
 * file's `RecordSet: Collection(...)` reference resolves.
 */
function filterStandaloneComplexTypes(
  complexTypes: EdmxComplexType[],
  tabularToHeader: Map<string, string>,
): EdmxComplexType[] {
  return complexTypes.filter((ct) => {
    if (!ct.name.endsWith('_RowType')) return true
    const stripped = ct.name.slice(0, -'_RowType'.length)
    // Only filter when the stripped name is a known tabular EntityType.
    return !tabularToHeader.has(stripped)
  })
}
