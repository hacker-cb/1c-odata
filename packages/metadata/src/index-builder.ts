import {
  type DataShape,
  DEFAULT_SHAPE,
  type EntitySchema,
  type FunctionSchema,
  type MetadataIndex,
  type NavigationSchema,
  type PropertySchema,
} from '@1c-odata/client'
import { setOwn } from '@1c-odata/client/internal'
import { computeClosure } from './analysis/closure.js'
import { detectValueStorage } from './analysis/value-storage.js'
import type { EdmxModel } from './parser/ast.js'
import { navigationTargetEnd } from './parser/edmx-parser.js'

/**
 * Build per-property constraint records for every EntityType + ComplexType.
 * Includes ValueStorage bases for EntityTypes and ComplexTypes.
 * Keys are the type's local name (no `<schemaNamespace>.` prefix). Consumed
 * by the runtime client for response validation / shaping.
 */
function buildSchemas(model: EdmxModel, keep?: (typeName: string) => boolean): Record<string, EntitySchema> {
  // Names from the EDMX are written as own keys (`setOwn`): a type or property named `__proto__` is an entry,
  // not the dictionary's prototype.
  const out: Record<string, EntitySchema> = {}
  for (const t of [...model.entityTypes, ...model.complexTypes]) {
    if (keep !== undefined && !keep(t.name)) continue
    const props: Record<string, PropertySchema> = {}
    for (const p of t.properties) {
      const ps: PropertySchema = { type: p.type, nullable: p.nullable }
      if (p.maxLength !== undefined) ps.maxLength = p.maxLength
      setOwn(props, p.name, ps)
    }
    const schema: EntitySchema = { properties: props }
    // EntityTypes and ComplexTypes alike: a tabular part's `<Doc>_<Part>_RowType` carries storages too (86 such
    // types in УТ 11.5) — without them its rows' halves stayed flat (#290).
    const valueStoragesSet = detectValueStorage(t)
    if (valueStoragesSet.size > 0) schema.valueStorages = [...valueStoragesSet].sort()
    setOwn(out, t.name, schema)
  }
  addNavigation(model, out)
  return out
}

/**
 * Record each EntityType's navigation properties in its schema — after every
 * schema exists, a target may come later in the EDMX. The target is the one
 * `parseEdmx` resolved (`resolvedTargetType`, as the closure and codegen read
 * it); only a navigation whose target is a type `schemas` holds is written
 * (the filter's closure keeps every target of a kept entity): one naming no
 * schema would read schema-less either way. `collection: true` where the
 * target end's multiplicity is `*`; 1С declares every navigation `0..1`, so
 * none carries it. A type named twice gets the navigations of its last
 * declaration, as its schema is (`buildSchemas`). The key goes after
 * `valueStorages`, leaving the rest of `__metadata.json` byte-for-byte as it
 * was.
 */
function addNavigation(model: EdmxModel, schemas: Record<string, EntitySchema>): void {
  const prefix = `${model.schemaNamespace}.`
  const assocByName = new Map(model.associations.map((a) => [a.name, a]))
  for (const t of model.entityTypes) {
    if (!Object.hasOwn(schemas, t.name)) continue
    const schema = schemas[t.name] as EntitySchema
    const navigation: Record<string, NavigationSchema> = {}
    for (const np of t.navigationProperties) {
      const targetType = np.resolvedTargetType
      if (targetType === undefined || !targetType.startsWith(prefix)) continue
      const target = targetType.slice(prefix.length)
      if (!Object.hasOwn(schemas, target)) continue
      const many = navigationTargetEnd(np, assocByName)?.multiplicity === '*'
      setOwn(navigation, np.name, many ? { type: target, collection: true } : { type: target })
    }
    if (Object.keys(navigation).length > 0) schema.navigation = navigation
    else delete schema.navigation
  }
}

/**
 * Build a runtime lookup map from EntitySet name to EntityType local name.
 * The EDMX `EntitySet.EntityType` attribute is fully qualified (e.g.
 * `StandardODATA.Catalog_X`); strip the schema-namespace prefix.
 *
 * Only sets whose type `schemas` holds — the filter's closure among them: a set
 * whose type lies in another namespace or is missing from the EDMX would name
 * a type no schema stands for, and `parseMetadataIndex` refuses such an index
 * whole. Without a schema the set reads and writes schema-less either way.
 */
function buildEntitySetToType(model: EdmxModel, schemas: Record<string, EntitySchema>): Record<string, string> {
  const prefix = `${model.schemaNamespace}.`
  const out: Record<string, string> = {}
  for (const set of model.entityContainer.entitySets) {
    const localName = set.entityType.startsWith(prefix) ? set.entityType.slice(prefix.length) : set.entityType
    if (!Object.hasOwn(schemas, localName)) continue
    setOwn(out, set.name, localName)
  }
  return out
}

/**
 * Record the row type of each read function bound to an entity set — a
 * register's virtual table — by set, then by function: a bindable GET
 * `FunctionImport` bound to a set `entitySetToType` lists (`entitySetPath`, read off its
 * `bindingParameter` in 1С, whose set and type names coincide) whose
 * `ReturnType` is `Collection(<ns>.<T>)` with `T` a type `schemas` holds
 * (#300). A write function (`Post`, `Unpost` — no `ReturnType`, a POST), one
 * returning a primitive and a POST one are not rows a read gets, and are left
 * out. 1С declares
 * each `SliceLast` / `SliceFirst` returning its set's own type and the others
 * `<type>_Balance`, `_Turnover`, … — read from the EDMX, never derived from
 * the name. A function named twice for a set keeps its last declaration.
 */
function buildFunctions(
  model: EdmxModel,
  schemas: Record<string, EntitySchema>,
  entitySetToType: Record<string, string>,
): Record<string, Record<string, FunctionSchema>> {
  const prefix = `${model.schemaNamespace}.`
  const out: Record<string, Record<string, FunctionSchema>> = {}
  for (const fi of model.entityContainer.functionImports) {
    const set = fi.entitySetPath
    // A virtual table is a bindable GET: a POST returning a collection is no table a read reaches, and an
    // import not declared bindable is no route under its set, whatever set its parameters name.
    if (
      fi.isBindable !== true ||
      fi.httpMethod !== 'GET' ||
      set === undefined ||
      !Object.hasOwn(entitySetToType, set)
    ) {
      continue
    }
    const rows = /^Collection\((.+)\)$/.exec(fi.returnType ?? '')?.[1]
    if (rows === undefined || !rows.startsWith(prefix)) continue
    const type = rows.slice(prefix.length)
    if (!Object.hasOwn(schemas, type)) continue
    if (!Object.hasOwn(out, set)) setOwn(out, set, {})
    setOwn(out[set] as Record<string, FunctionSchema>, fi.name, { type })
  }
  return out
}

/**
 * Record, in the schema of each ComplexType row of a register's virtual table
 * (`<Reg>_Balance`, `_Turnover`, `_BalanceAndTurnover`, …), the navigations an
 * `$expand` of that row can follow (#318). 1С declares none on such a row — a
 * ComplexType carries no `NavigationProperty`, a dimension there being only
 * `<X>_Key` — yet answers `<Reg>/Balance()?$expand=<X>` with the entity under
 * `<X>`, beside `<X>_Key`, as on the register's records.
 *
 * Read from the declarations: the row type is the `ReturnType` of a read
 * function bound to the register's set (`functions`, from its
 * `bindingParameter`); the navigations are those of the register's record
 * type `<type>_RecordType` — the EntityType 1С declares them on, linked to the
 * register by name as the closure links it — as `addNavigation` recorded them,
 * so only one whose target the index holds. A row gets the navigation `<X>`
 * of the record type where it has a property `<X>_Key` and none named `<X>`;
 * nothing is derived from a name beyond that. So an accounting register's
 * `Account_Key` / `Валюта_Key` get none: its record type declares `AccountDr`
 * / `AccountCr`, never `Account`, and such an expanded entity reads
 * schema-less. A row type more than one register of the EDMX returns, whose
 * registers would give it different navigations, gets none (1С declares no
 * such type) — judged on the whole EDMX, so a filter that keeps one of those
 * registers gives the row none either. Each navigation is a copy: no two
 * schemas share one object.
 */
function addRowNavigation(
  model: EdmxModel,
  schemas: Record<string, EntitySchema>,
  entitySetToType: Record<string, string>,
  functions: Record<string, Record<string, FunctionSchema>>,
): void {
  const complexNames = new Set(model.complexTypes.map((c) => c.name))
  const conflicted = conflictedRows(model, complexNames)
  for (const [set, fns] of Object.entries(functions)) {
    const recordType = `${entitySetToType[set]}_RecordType`
    const declared = Object.hasOwn(schemas, recordType) ? schemas[recordType]?.navigation : undefined
    for (const { type } of Object.values(fns)) {
      if (!complexNames.has(type) || conflicted.has(type) || !Object.hasOwn(schemas, type)) continue
      const navigation = rowNavigation(schemas[type] as EntitySchema, declared ?? {})
      if (Object.keys(navigation).length > 0) (schemas[type] as EntitySchema).navigation = navigation
    }
  }
}

/**
 * The row types two registers of the EDMX return with different navigations
 * — read off the whole model, whatever the filter keeps: the bindable GET
 * functions returning `Collection(<ns>.T)` of a ComplexType, by the type of
 * the set each is bound to, and the navigations of that type's
 * `<type>_RecordType` a row of T would take (`rowNavigation`'s rule, by
 * target type name).
 */
function conflictedRows(model: EdmxModel, complexNames: Set<string>): Set<string> {
  const prefix = `${model.schemaNamespace}.`
  const local = (t: string): string | undefined => (t.startsWith(prefix) ? t.slice(prefix.length) : undefined)
  const typeOfSet = new Map(model.entityContainer.entitySets.map((s) => [s.name, local(s.entityType)]))
  // The last declaration of a name wins, as in `buildSchemas`.
  const entityByName = new Map(model.entityTypes.map((t) => [t.name, t]))
  const rowProps = new Map(model.complexTypes.map((c) => [c.name, new Set(c.properties.map((p) => p.name))]))
  const seen = new Map<string, string>()
  const out = new Set<string>()
  for (const fi of model.entityContainer.functionImports) {
    if (fi.isBindable !== true || fi.httpMethod !== 'GET' || fi.entitySetPath === undefined) continue
    const owner = typeOfSet.get(fi.entitySetPath)
    const rows = /^Collection\((.+)\)$/.exec(fi.returnType ?? '')?.[1]
    const row = rows === undefined ? undefined : local(rows)
    if (owner === undefined || row === undefined || !complexNames.has(row)) continue
    const props = rowProps.get(row) ?? new Set<string>()
    const navigation: string[] = []
    for (const np of entityByName.get(`${owner}_RecordType`)?.navigationProperties ?? []) {
      if (props.has(`${np.name}_Key`) && !props.has(np.name)) navigation.push(`${np.name}=${np.resolvedTargetType}`)
    }
    const signature = navigation.sort().join('\n')
    const before = seen.get(row)
    if (before === undefined) seen.set(row, signature)
    else if (before !== signature) out.add(row)
  }
  return out
}

/** The navigations of `declared` a row reaches: `<X>` where the row has `<X>_Key` and no property `<X>`. */
function rowNavigation(
  row: EntitySchema,
  declared: Record<string, NavigationSchema>,
): Record<string, NavigationSchema> {
  const navigation: Record<string, NavigationSchema> = {}
  for (const name of Object.keys(row.properties)) {
    if (!name.endsWith('_Key')) continue
    const base = name.slice(0, -'_Key'.length)
    if (Object.hasOwn(declared, base) && !Object.hasOwn(row.properties, base)) {
      setOwn(navigation, base, { ...(declared[base] as NavigationSchema) })
    }
  }
  return navigation
}

/**
 * Build the enum catalog. Maps each EnumType to its underlyingType and
 * members (with numeric values).
 *
 * Duplicate EnumType names (1С `trade.xml` ships `AllowedLength` twice) are
 * deduped first-occurrence-wins to stay consistent with `emitEnumsFile` —
 * otherwise the index would describe a different enum than `enums.ts` does
 * for the same name.
 */
function buildEnums(model: EdmxModel): NonNullable<MetadataIndex['enums']> {
  // Null-prototype dict — avoids prototype-pollution if any EnumType ever
  // happens to be named e.g. `__proto__` or `constructor` (defensive; not
  // observed in 1С EDMX). Combined with Object.hasOwn so the `in` check
  // can't leak through the prototype chain.
  const out = Object.create(null) as NonNullable<MetadataIndex['enums']>
  for (const et of model.enumTypes) {
    if (Object.hasOwn(out, et.name)) continue
    out[et.name] = {
      underlyingType: et.underlyingType,
      members: et.members.map((m) => ({
        name: m.name,
        ...(m.value !== undefined ? { value: Number(m.value) } : {}),
      })),
    }
  }
  return out
}

/**
 * Options for {@link buildMetadataIndex}.
 *
 * @public
 */
export interface BuildMetadataIndexOptions {
  /**
   * Data-shape decisions. Resolved to `{ int64Mode: 'number', dateMode:
   * 'date' }` defaults and ALWAYS persisted in the returned index — the
   * runtime parser reads `metadataIndex.shape` to decide conversions, so an
   * absent field would silently mean "no conversion" instead of "documented
   * default".
   */
  shape?: DataShape
  /**
   * Optional entity-type whitelist predicate. When provided, the index is
   * narrowed to the transitive dependency closure of matching types (same
   * expansion codegen applies to `include` globs): `schemas` keeps closure
   * entities + complex types, `entitySetToType` keeps sets whose type is in
   * the closure. Enums are always kept in full (they are global and 1С does
   * not type properties with enum references). Default: the full model.
   */
  filter?: (entityTypeName: string) => boolean
}

/**
 * Build a runtime {@link MetadataIndex} from a parsed EDMX model — the same
 * structure codegen emits as `__metadata.json`, minus the CLI-only debug
 * sections (counts, closure stats, input hashes).
 *
 * This is the single source of truth for the index content: `@1c-odata/cli`
 * composes this function when emitting `__metadata.json`, and runtime
 * consumers call it directly (e.g. after fetching `$metadata` from a live
 * base) to get full date / Int64 / ValueStorage handling and write
 * validation without any generated files.
 *
 * The result is plain JSON-serializable data — safe to cache with
 * `JSON.stringify` / `JSON.parse`.
 *
 * @public
 */
export function buildMetadataIndex(model: EdmxModel, opts: BuildMetadataIndexOptions = {}): MetadataIndex {
  const shape: DataShape = {
    int64Mode: opts.shape?.int64Mode ?? DEFAULT_SHAPE.int64Mode,
    dateMode: opts.shape?.dateMode ?? DEFAULT_SHAPE.dateMode,
  }
  let keep: ((typeName: string) => boolean) | undefined
  if (opts.filter !== undefined) {
    const closure = computeClosure(model, opts.filter)
    keep = (typeName) => closure.entities.has(typeName) || closure.complexTypes.has(typeName)
  }
  const schemas = buildSchemas(model, keep)
  const entitySetToType = buildEntitySetToType(model, schemas)
  const index: MetadataIndex = {
    schemaNamespace: model.schemaNamespace,
    schemas,
    entitySetToType,
    shape,
    enums: buildEnums(model),
  }
  // Last, and only where there is one: the rest of `__metadata.json` stays byte-for-byte as it was.
  const functions = buildFunctions(model, schemas, entitySetToType)
  addRowNavigation(model, schemas, entitySetToType, functions)
  if (Object.keys(functions).length > 0) index.functions = functions
  return index
}
