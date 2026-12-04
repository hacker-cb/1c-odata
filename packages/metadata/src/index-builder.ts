import {
  type DataShape,
  DEFAULT_SHAPE,
  type EntitySchema,
  type FunctionSchema,
  type MetadataIndex,
  type NavigationSchema,
  type PropertySchema,
} from '@1c-odata/client'
import { assertShape, setOwn } from '@1c-odata/client/internal'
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
 * The navigations an `$expand` of a register's virtual table row can follow,
 * by row type (#318) — `<Reg>_Balance`, `_Turnover`, `_BalanceAndTurnover`, ….
 * 1С declares none on such a row — a ComplexType carries no
 * `NavigationProperty`, a dimension there being only `<X>_Key` — yet answers
 * `<Reg>/Balance()?$expand=<X>` with the entity under `<X>`, beside `<X>_Key`,
 * as on the register's records.
 *
 * Read from the declarations, as an unfiltered index holds them (`schemas`,
 * `entitySetToType`, `functions` built without a filter): the row type is the
 * `ReturnType` of a read function bound to the register's set (`functions`,
 * from its `bindingParameter`); the navigations are those of the register's
 * record type `<type>_RecordType` — the EntityType 1С declares them on, linked
 * to the register by name as the closure links it — as `addNavigation`
 * recorded them. A row gets the navigation `<X>` of the record type where it
 * has a property `<X>_Key` and none named `<X>`. An accounting register's
 * record type declares a dimension split by side — `AccountDr` / `AccountCr`,
 * `ВалютаDr` / `ВалютаCr` — never `Account`, while its `_Balance` / `_Turnover`
 * row holds the one `Account_Key` and 1С expands `Account` there (#330): such a
 * row gets `<X>` where the record type declares both `<X>Dr` and `<X>Cr`, they
 * lead to the same target, and it has no `<X>_Key` of its own (whose `<X>` the
 * index leaves out where its target is not held — the pair never stands in). Nothing is derived from a name beyond those two
 * forms — the name `<X>` is the row's own `<X>_Key`, the pair a declaration —
 * so the `_Turnover` row's `BalancedAccount_Key` / `<X>Balanced_Key` and the
 * subconto tables' `Type_Key` / `ExtDimensionType…_Key` get none (no record
 * type declares `BalancedAccountDr`, nor a navigation to a subconto type), and
 * those expanded entities read schema-less. A row type two registers return,
 * whose registers would give it different navigations, gets none (1С declares
 * no such type).
 */
function rowNavigations(
  schemas: Record<string, EntitySchema>,
  entitySetToType: Record<string, string>,
  functions: Record<string, Record<string, FunctionSchema>>,
  complexNames: Set<string>,
): Map<string, Record<string, NavigationSchema> | null> {
  const found = new Map<string, Record<string, NavigationSchema> | null>()
  for (const [set, fns] of Object.entries(functions)) {
    const recordType = `${entitySetToType[set]}_RecordType`
    const record = Object.hasOwn(schemas, recordType) ? schemas[recordType] : undefined
    const declared = record?.navigation ?? {}
    const recordProperties = record?.properties ?? {}
    for (const { type } of Object.values(fns)) {
      if (!complexNames.has(type) || !Object.hasOwn(schemas, type)) continue
      const navigation = rowNavigation(schemas[type] as EntitySchema, declared, recordProperties)
      const before = found.get(type)
      if (before === undefined) found.set(type, navigation)
      else if (before !== null && JSON.stringify(before) !== JSON.stringify(navigation)) found.set(type, null)
    }
  }
  return found
}

/**
 * Write each row type's navigations (`rowNavigations`) into its schema — those
 * whose target `schemas` holds, each its own object. `full` is the unfiltered
 * build: a filtered index gives a row what the unfiltered one gives it, never
 * more, so a filter keeping one of two registers that share a row type cannot
 * hide their conflict.
 */
function addRowNavigation(
  model: EdmxModel,
  schemas: Record<string, EntitySchema>,
  full: {
    schemas: Record<string, EntitySchema>
    entitySetToType: Record<string, string>
    functions: Record<string, Record<string, FunctionSchema>>
  },
): void {
  const complexNames = new Set(model.complexTypes.map((c) => c.name))
  for (const [type, navigation] of rowNavigations(full.schemas, full.entitySetToType, full.functions, complexNames)) {
    if (navigation === null || !Object.hasOwn(schemas, type)) continue
    const kept: Record<string, NavigationSchema> = {}
    for (const [name, nav] of Object.entries(navigation)) {
      if (Object.hasOwn(schemas, nav.type)) setOwn(kept, name, { ...nav })
    }
    if (Object.keys(kept).length > 0) (schemas[type] as EntitySchema).navigation = kept
  }
}

/**
 * The navigations of `declared` a row reaches: `<X>` where the row has `<X>_Key` and no property `<X>` — the
 * record type's own `<X>`, or else, where the record type has no `<X>_Key` of its own (whose navigation the index
 * may have left out for want of its target), its `<X>Dr` where it declares `<X>Cr` alike (an accounting
 * register's dimension split by side, #330).
 */
function rowNavigation(
  row: EntitySchema,
  declared: Record<string, NavigationSchema>,
  recordProperties: Record<string, unknown>,
): Record<string, NavigationSchema> {
  const navigation: Record<string, NavigationSchema> = {}
  for (const name of Object.keys(row.properties)) {
    if (!name.endsWith('_Key')) continue
    const base = name.slice(0, -'_Key'.length)
    if (Object.hasOwn(row.properties, base)) continue
    const found = Object.hasOwn(declared, base)
      ? declared[base]
      : Object.hasOwn(recordProperties, name)
        ? undefined
        : sidedNavigation(declared, base)
    if (found !== undefined) setOwn(navigation, base, found as NavigationSchema)
  }
  return navigation
}

/** `<base>Dr` of `declared` where `<base>Cr` is declared too and leads to the same target; otherwise none. */
function sidedNavigation(declared: Record<string, NavigationSchema>, base: string): NavigationSchema | undefined {
  const dr = Object.hasOwn(declared, `${base}Dr`) ? declared[`${base}Dr`] : undefined
  const cr = Object.hasOwn(declared, `${base}Cr`) ? declared[`${base}Cr`] : undefined
  if (dr === undefined || cr === undefined) return undefined
  return dr.type === cr.type && dr.collection === cr.collection ? dr : undefined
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

/** `schemas`, `entitySetToType` and `functions` of the unfiltered index — what a filtered build's row navigations are read from. */
function unfiltered(model: EdmxModel) {
  const schemas = buildSchemas(model)
  const entitySetToType = buildEntitySetToType(model, schemas)
  return { schemas, entitySetToType, functions: buildFunctions(model, schemas, entitySetToType) }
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
   * default". Checked as `validateConnection` checks a connection's `shape`:
   * a value off its list (`int64Mode: 'BigInt'`) throws an
   * `InvalidArgumentError` (`argument: 'shape.int64Mode'`) rather than being
   * baked into an index `parseMetadataIndex` refuses (#345).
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
  // Read once: the shape checked is the shape persisted.
  const given = opts.shape
  assertShape(given, 'shape', 'BuildMetadataIndexOptions.shape')
  const shape: DataShape = {
    int64Mode: given?.int64Mode ?? DEFAULT_SHAPE.int64Mode,
    dateMode: given?.dateMode ?? DEFAULT_SHAPE.dateMode,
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
  addRowNavigation(model, schemas, keep === undefined ? { schemas, entitySetToType, functions } : unfiltered(model))
  if (Object.keys(functions).length > 0) index.functions = functions
  return index
}
