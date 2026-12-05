import { InvalidArgumentError } from '../errors.js'
import { setOwn } from '../own-key.js'
import type { EntitySchema, FunctionSchema, MetadataIndex, NavigationSchema, PropertySchema } from '../validate.js'
import type { EdmxEntityType, EdmxModel } from './ast.js'
import { navigationTargetEnd, parseEdmx } from './edmx-parser.js'
import { detectValueStorage } from './value-storage.js'

/**
 * Build per-property constraint records for every EntityType + ComplexType.
 * Includes ValueStorage bases for EntityTypes and ComplexTypes.
 * Keys are the type's local name (no `<schemaNamespace>.` prefix). Consumed
 * by the runtime client for response validation / shaping.
 */
function buildSchemas(model: EdmxModel): Record<string, EntitySchema> {
  // Names from the EDMX are written as own keys (`setOwn`): a type or property named `__proto__` is an entry,
  // not the dictionary's prototype.
  const out: Record<string, EntitySchema> = {}
  for (const t of [...model.entityTypes, ...model.complexTypes]) {
    const props: Record<string, PropertySchema> = {}
    for (const p of t.properties) {
      const ps: PropertySchema = { type: p.type, nullable: p.nullable }
      if (p.maxLength !== undefined) ps.maxLength = p.maxLength
      setOwn(props, p.name, ps)
    }
    const schema: EntitySchema = { properties: props }
    // An EntityType's `<Key>`, in its EDMX order (`dropBrokenKeys` leaves out one that names a property the schema does not hold).
    const key = (t as Partial<EdmxEntityType>).key
    if (key !== undefined && key.length > 0) schema.key = [...key]
    // EntityTypes and ComplexTypes alike: a tabular part's `<Doc>_<Part>_RowType` carries storages too (86 such
    // types in УТ 11.5) — without them its rows' halves stayed flat (#290).
    const valueStoragesSet = detectValueStorage(t)
    if (valueStoragesSet.size > 0) schema.valueStorages = [...valueStoragesSet].sort()
    setOwn(out, t.name, schema)
  }
  dropDanglingProperties(model, out)
  dropBrokenKeys(out)
  addNavigation(model, out)
  return out
}

/**
 * Leave out each key naming a property its schema does not hold — a `<PropertyRef>` to no declared property, or to
 * one `dropDanglingProperties` left out — and one naming a property twice: a key short of a name, or with one
 * repeated, identifies no entity, and `parseMetadataIndex` refuses an index carrying one. The type is read as one with
 * no key, as a ComplexType is. 1С declares none such (УТ 11.5, БП 3.0).
 */
function dropBrokenKeys(schemas: Record<string, EntitySchema>): void {
  for (const schema of Object.values(schemas)) {
    if (schema.key === undefined) continue
    const names = new Set(schema.key)
    if (names.size !== schema.key.length || schema.key.some((k) => !Object.hasOwn(schema.properties, k))) {
      delete schema.key
    }
  }
}

/**
 * Leave out each property whose type names neither a type `schemas` holds nor an enumeration of the EDMX
 * (another namespace's, or one the document does not declare) — as a navigation or a virtual table leading nowhere
 * is left out: the index never carries a reference `parseMetadataIndex` would refuse, and the rest of the base
 * stays readable. Such a field is one outside the schema. 1С declares none (УТ 11.5, БП 3.0).
 */
function dropDanglingProperties(model: EdmxModel, schemas: Record<string, EntitySchema>): void {
  const prefix = `${model.schemaNamespace}.`
  const enums = new Set(model.enumTypes.map((e) => e.name))
  for (const schema of Object.values(schemas)) {
    for (const [name, prop] of Object.entries(schema.properties)) {
      const inner = /^Collection\((.*)\)$/.exec(prop.type)?.[1] ?? prop.type
      if (inner.startsWith('Edm.')) continue
      // A bare local name (`Collection(Строка)`) is read as the schema's own, as `typeNameOfRef` reads it.
      const local = inner.startsWith(prefix) ? inner.slice(prefix.length) : inner
      if (!Object.hasOwn(schemas, local) && !enums.has(local)) delete schema.properties[name]
    }
  }
}

/**
 * Record each EntityType's navigation properties in its schema — after every
 * schema exists, a target may come later in the EDMX. The target is the one
 * `parseEdmx` resolved (`resolvedTargetType`); only a navigation whose target
 * is a type `schemas` holds is written: one naming no schema would leave the
 * index with a reference leading nowhere. `collection: true` where the
 * target end's multiplicity is `*`; 1С declares every navigation `0..1`, so
 * none carries it. A type named twice gets the navigations of its last
 * declaration, as its schema is (`buildSchemas`). The key goes after
 * `valueStorages`.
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
 * Only sets whose type `schemas` holds: a set whose type lies in another namespace or is missing from the EDMX would name
 * a type no schema stands for, and `parseMetadataIndex` refuses such an index
 * whole. A set left out is refused at its first request, as any set the
 * schema does not hold.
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
 * Read from the declarations (`schemas`, `entitySetToType`, `functions`): the row type is the
 * `ReturnType` of a read function bound to the register's set (`functions`,
 * from its `bindingParameter`); the navigations are those of the register's
 * record type `<type>_RecordType` — the EntityType 1С declares them on, linked
 * to the register by name — as `addNavigation`
 * recorded them. A row gets the navigation `<X>` of the record type where it
 * has a property `<X>_Key` and none named `<X>`. An accounting register's
 * record type declares a dimension split by side — `AccountDr` / `AccountCr`,
 * `ВалютаDr` / `ВалютаCr` — never `Account`, while its `_Balance` / `_Turnover`
 * row holds the one `Account_Key` and 1С expands `Account` there (#330): such a
 * row gets `<X>` where the record type declares both `<X>Dr` and `<X>Cr`, they
 * lead to the same target, and it has no `<X>_Key` of its own (whose `<X>` the
 * index leaves out where its target is not held — the pair never stands in). The correspondence of an
 * accounting register's `Turnovers` row — `BalancedAccount_Key` beside the navigation `Account`,
 * `<X>Balanced_Key` beside `<X>` — gets that dimension's target (#370; 1С expands it so, checked live); no other
 * row's field of such a name does. Nothing else is derived from a name: the
 * subconto tables' `Type_Key` / `ExtDimensionType…_Key` get none — the EDMX links no subconto type to the row
 * (the chart of accounts' `ExtDimensionTypes` row is a ComplexType with no navigation): an entity expanded under
 * such a name has no schema, and the request is refused before it goes. A row type two registers return,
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
    for (const [fn, { type }] of Object.entries(fns)) {
      if (!complexNames.has(type) || !Object.hasOwn(schemas, type)) continue
      // The correspondence is an accounting register's turnovers' alone (#370).
      const turnovers = set.startsWith('AccountingRegister_') && fn === 'Turnovers'
      const navigation = rowNavigation(schemas[type] as EntitySchema, declared, recordProperties, turnovers)
      const before = found.get(type)
      if (before === undefined) found.set(type, navigation)
      else if (before !== null && JSON.stringify(before) !== JSON.stringify(navigation)) found.set(type, null)
    }
  }
  return found
}

/**
 * Write each row type's navigations (`rowNavigations`) into its schema, each
 * its own object. `rowNavigations` names only types `schemas` holds, and a
 * record type's navigations lead only to targets it holds (`addNavigation`).
 */
function addRowNavigation(
  model: EdmxModel,
  schemas: Record<string, EntitySchema>,
  entitySetToType: Record<string, string>,
  functions: Record<string, Record<string, FunctionSchema>>,
): void {
  const complexNames = new Set(model.complexTypes.map((c) => c.name))
  for (const [type, navigation] of rowNavigations(schemas, entitySetToType, functions, complexNames)) {
    if (navigation === null || Object.keys(navigation).length === 0) continue
    const own: Record<string, NavigationSchema> = {}
    for (const [name, nav] of Object.entries(navigation)) setOwn(own, name, { ...nav })
    ;(schemas[type] as EntitySchema).navigation = own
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
  turnovers: boolean,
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
  if (turnovers) addCorrespondence(row, navigation)
  return navigation
}

/**
 * The correspondence an accounting register's `Turnovers` row carries (#370), added to its `navigation`:
 * `BalancedAccount` the target of `Account`, `<X>Balanced` that of `<X>`.
 */
function addCorrespondence(row: EntitySchema, navigation: Record<string, NavigationSchema>): void {
  // `BalancedAccount_Key` beside `Account_Key`, `<X>Balanced_Key` beside `<X>_Key` — 1С expands it as it expands the
  // dimension itself (checked live, БП 3.0 `Хозрасчетный/Turnovers`): the same target, where the row has that
  // dimension's navigation and the key is an `Edm.Guid` and no property of the name stands beside it.
  for (const [name, prop] of Object.entries(row.properties)) {
    if (!name.endsWith('_Key') || prop.type !== 'Edm.Guid') continue
    const base = name.slice(0, -'_Key'.length)
    if (Object.hasOwn(row.properties, base) || Object.hasOwn(navigation, base)) continue
    const dimension = correspondenceOf(base)
    if (dimension !== undefined && Object.hasOwn(navigation, dimension)) {
      setOwn(navigation, base, navigation[dimension] as NavigationSchema)
    }
  }
}

/**
 * The dimension a correspondence field of a `Turnovers` row stands for — `BalancedAccount` → `Account`,
 * `<X>Balanced` → `<X>` (1С's names of the corresponding account and dimensions) — else `undefined`.
 */
function correspondenceOf(base: string): string | undefined {
  if (base === 'BalancedAccount') return 'Account'
  return base.endsWith('Balanced') && base.length > 'Balanced'.length ? base.slice(0, -'Balanced'.length) : undefined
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
 * deduped first-occurrence-wins.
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
 * Build a runtime {@link MetadataIndex} from EDMX text — a `$metadata`
 * document you hold: a small fragment for tests without a live base, or a
 * stored copy. `parseEdmx` + {@link buildMetadataIndexFromModel}, the one
 * code path that produces the index, the one `SchemaSource` builds a live
 * base's index with.
 *
 * Throws `MetadataError` for text that is no EDMX document, and
 * `InvalidArgumentError` for anything but a string (`argument: 'edmxXml'`).
 * The options 0.14 removed — `filter`, and `shape`, now a setting of the
 * client (`ODataV3ClientOptions.shape` / `Connection.shape`) — are refused
 * (`argument: 'filter'` / `'shape'`) rather than ignored.
 *
 * The result is plain JSON-serializable data — safe to cache with
 * `JSON.stringify` / `JSON.parse` and revive with `parseMetadataIndex`.
 *
 * @example
 * ```ts
 * const metadataIndex = buildMetadataIndex(await readFile('fixtures/catalog.xml', 'utf8'))
 * const client = new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex })
 * ```
 *
 * @public
 */
export function buildMetadataIndex(edmxXml: string): MetadataIndex {
  if (typeof edmxXml !== 'string') {
    throw new InvalidArgumentError('edmxXml must be EDMX text (a string) — the $metadata document', {
      argument: 'edmxXml',
    })
  }
  // 0.14 removed the options: untyped code — or an options object in a variable — passing one would
  // otherwise get an index built without it, and no word.
  // biome-ignore lint/complexity/noArguments: the removed second parameter is read only to refuse it
  refuseRemovedOptions(arguments[1])
  return buildMetadataIndexFromModel(parseEdmx(edmxXml))
}

/** The options `buildMetadataIndex` took before 0.14, refused by name rather than ignored. */
function refuseRemovedOptions(opts: unknown): void {
  if (opts === undefined || opts === null || typeof opts !== 'object') return
  const o = opts as { filter?: unknown; shape?: unknown }
  if (o.filter !== undefined) {
    throw new InvalidArgumentError(
      'filter was removed in 0.14: the index is always built from the whole EDMX — drop the option',
      { argument: 'filter' },
    )
  }
  if (o.shape !== undefined) {
    throw new InvalidArgumentError(
      'shape was removed from the index in 0.14: it is a setting of the client — pass it as ODataV3ClientOptions.shape / Connection.shape',
      { argument: 'shape' },
    )
  }
}

/**
 * Build a runtime {@link MetadataIndex} from a parsed EDMX model — the one
 * code path that produces the index ({@link buildMetadataIndex} and the
 * `$metadata` download compose it).
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`.
 */
export function buildMetadataIndexFromModel(model: EdmxModel): MetadataIndex {
  const schemas = buildSchemas(model)
  const entitySetToType = buildEntitySetToType(model, schemas)
  const index: MetadataIndex = {
    schemaNamespace: model.schemaNamespace,
    schemas,
    entitySetToType,
    enums: buildEnums(model),
  }
  // Last, and only where there is one.
  const functions = buildFunctions(model, schemas, entitySetToType)
  addRowNavigation(model, schemas, entitySetToType, functions)
  if (Object.keys(functions).length > 0) index.functions = functions
  return index
}
