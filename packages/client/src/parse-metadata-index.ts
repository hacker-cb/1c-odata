import { MetadataError } from './errors.js'
import { isEnumType } from './schema-lookup.js'
import type { EntitySchema, MetadataIndex } from './validate.js'

/**
 * Runtime-validate an already-parsed `MetadataIndex` value — a cache entry
 * (`JSON.parse` of a stored index), an HTTP response,
 * or any other transport.
 *
 * Validates structural shape: `schemaNamespace`, `schemas`, `entitySetToType`,
 * optional `enums`, optional `functions` — and that every `entitySetToType` value
 * names a type `schemas` holds as its own key (an inherited name such as
 * `constructor` is none), that a property's `maxLength` is a non-negative
 * integer, and that a schema's `key` is a non-empty list of distinct names,
 * each a property of that schema.
 *
 * An index carrying `shape` — one 0.13 built, the data shape baked in — is
 * refused: since 0.14 the index is the schema alone and the shape a setting
 * of the client (`ODataV3ClientOptions.shape` / `Connection.shape`). Ignoring it
 * would read the base under another shape without a word (a stored
 * `int64Mode: 'bigint'` turned into numbers); rebuild the index instead. Mismatches throw `MetadataError` with a
 * JSON-path breadcrumb pointing at the offending node (e.g.
 * `$.schemas.Catalog_X.properties.Y.type`). `source` is only used in error
 * messages to say where the data came from.
 *
 * @public
 */
export function parseMetadataIndex(data: unknown, source = '<metadata index>'): MetadataIndex {
  assertMetadataIndex(data, source, '$')
  return data
}

// ── type guards ──────────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function fail(filePath: string, subpath: string, expected: string, got: unknown): never {
  const gotDesc = got === null ? 'null' : Array.isArray(got) ? 'array' : typeof got
  throw new MetadataError(`Invalid metadata at ${filePath} ${subpath}: expected ${expected}, got ${gotDesc}`)
}

function assertString(v: unknown, filePath: string, path: string): asserts v is string {
  if (typeof v !== 'string') fail(filePath, path, 'string', v)
}

function assertBoolean(v: unknown, filePath: string, path: string): asserts v is boolean {
  if (typeof v !== 'boolean') fail(filePath, path, 'boolean', v)
}

function assertPlainObject(v: unknown, filePath: string, path: string): asserts v is Record<string, unknown> {
  if (!isPlainObject(v)) fail(filePath, path, 'object', v)
}

function assertPropertySchema(v: unknown, filePath: string, path: string): void {
  assertPlainObject(v, filePath, path)
  assertString(v.type, filePath, `${path}.type`)
  assertBoolean(v.nullable, filePath, `${path}.nullable`)
  // A negative or fractional length would refuse every write of a string into the field under
  // `validateOnWrite`: a damaged stored entry must fail here, not block writes later.
  const max = v.maxLength
  if (max !== undefined && (typeof max !== 'number' || !Number.isInteger(max) || max < 0)) {
    const got = typeof max === 'number' ? String(max) : max === null ? 'null' : typeof max
    throw new MetadataError(
      `Invalid metadata at ${filePath} ${path}.maxLength: expected a non-negative integer, got ${got}`,
    )
  }
}

function assertEntitySchema(v: unknown, filePath: string, path: string): void {
  assertPlainObject(v, filePath, path)
  assertPlainObject(v.properties, filePath, `${path}.properties`)
  for (const [name, prop] of Object.entries(v.properties)) {
    assertPropertySchema(prop, filePath, `${path}.properties.${name}`)
  }
  if (v.valueStorages !== undefined) {
    if (!Array.isArray(v.valueStorages)) fail(filePath, `${path}.valueStorages`, 'array', v.valueStorages)
    for (const [i, x] of v.valueStorages.entries()) assertString(x, filePath, `${path}.valueStorages[${i}]`)
  }
  if (v.key !== undefined) assertKey(v.key, v.properties, filePath, `${path}.key`)
  if (v.navigation !== undefined) {
    assertPlainObject(v.navigation, filePath, `${path}.navigation`)
    for (const [name, nav] of Object.entries(v.navigation))
      assertNavigationSchema(nav, filePath, `${path}.navigation.${name}`)
  }
}

/**
 * An EntityType's key: a non-empty array of distinct names, each an own enumerable property of the schema — a key
 * naming a field the schema does not hold, or one field twice, would have a stream ordered and deduplicated, and a
 * written entity named, by a field no reply carries.
 */
function assertKey(v: unknown, properties: Record<string, unknown>, filePath: string, path: string): void {
  if (!Array.isArray(v)) fail(filePath, path, 'array', v)
  if (v.length === 0) fail(filePath, path, 'non-empty array', v)
  const seen = new Set<string>()
  for (const [i, name] of v.entries()) {
    assertString(name, filePath, `${path}[${i}]`)
    if (seen.has(name)) {
      throw new MetadataError(
        `Invalid metadata at ${filePath} ${path}[${i}]: ${JSON.stringify(name)} is named twice in the key`,
      )
    }
    seen.add(name)
    if (!Object.prototype.propertyIsEnumerable.call(properties, name)) {
      throw new MetadataError(
        `Invalid metadata at ${filePath} ${path}[${i}]: key field ${JSON.stringify(name)} is not a property of the schema`,
      )
    }
  }
}

/** A navigation entry's shape; whether its `type` is a schema of the index is {@link danglingReference}'s. */
function assertNavigationSchema(v: unknown, filePath: string, path: string): void {
  assertPlainObject(v, filePath, path)
  assertString(v.type, filePath, `${path}.type`)
  if (v.collection !== undefined && v.collection !== true) fail(filePath, `${path}.collection`, 'true', v.collection)
}

/**
 * The virtual tables' row types — by set, then by function, each `{ type }`; whether a `type` is a schema of the
 * index is {@link danglingReference}'s.
 */
function assertFunctions(v: unknown, filePath: string, path: string): void {
  assertPlainObject(v, filePath, path)
  for (const [set, fns] of Object.entries(v)) {
    assertPlainObject(fns, filePath, `${path}.${set}`)
    for (const [name, fn] of Object.entries(fns)) {
      assertPlainObject(fn, filePath, `${path}.${set}.${name}`)
      assertString(fn.type, filePath, `${path}.${set}.${name}.type`)
    }
  }
}

function assertEnumCatalog(v: unknown, filePath: string, path: string): void {
  assertPlainObject(v, filePath, path)
  for (const [name, def] of Object.entries(v)) {
    assertPlainObject(def, filePath, `${path}.${name}`)
    assertString(def.underlyingType, filePath, `${path}.${name}.underlyingType`)
    if (!Array.isArray(def.members)) fail(filePath, `${path}.${name}.members`, 'array', def.members)
    for (const [i, m] of def.members.entries()) {
      assertPlainObject(m, filePath, `${path}.${name}.members[${i}]`)
      assertString(m.name, filePath, `${path}.${name}.members[${i}].name`)
      if (m.value !== undefined && typeof m.value !== 'number') {
        fail(filePath, `${path}.${name}.members[${i}].value`, 'number', m.value)
      }
    }
  }
}

function assertMetadataIndex(v: unknown, filePath: string, path: string): asserts v is MetadataIndex {
  assertPlainObject(v, filePath, path)
  assertString(v.schemaNamespace, filePath, `${path}.schemaNamespace`)
  if (v.schemaNamespace === '') fail(filePath, `${path}.schemaNamespace`, 'non-empty string', v.schemaNamespace)
  assertPlainObject(v.schemas, filePath, `${path}.schemas`)
  for (const [name, schema] of Object.entries(v.schemas)) {
    assertEntitySchema(schema, filePath, `${path}.schemas.${name}`)
  }
  assertPlainObject(v.entitySetToType, filePath, `${path}.entitySetToType`)
  for (const [name, type] of Object.entries(v.entitySetToType)) {
    assertString(type, filePath, `${path}.entitySetToType.${name}`)
    // Every reader looks a set's schema up by this name; one `schemas` lacks leaves the set without one
    // — an inherited name (`constructor`) would hand the reader `Object` for a schema. Enumerable
    // own keys only: those are the schemas the loop above validated.
    if (!Object.prototype.propertyIsEnumerable.call(v.schemas, type)) {
      throw new MetadataError(
        `Invalid metadata at ${filePath} ${path}.entitySetToType.${name}: ` +
          `type ${JSON.stringify(type)} is not in ${path}.schemas`,
      )
    }
  }
  if (v.shape !== undefined) {
    throw new MetadataError(
      `Invalid metadata at ${filePath} ${path}.shape: the index holds no data shape since 0.14 — ` +
        'set ODataV3ClientOptions.shape / Connection.shape, and rebuild the index (buildMetadataIndex, a SchemaSource)',
    )
  }
  if (v.enums !== undefined) assertEnumCatalog(v.enums, filePath, `${path}.enums`)
  if (v.functions !== undefined) assertFunctions(v.functions, filePath, `${path}.functions`)
  const dangling = danglingReference(v as unknown as MetadataIndex)
  if (dangling !== undefined) {
    throw new MetadataError(
      `Invalid metadata at ${filePath} ${path}.${dangling.at}: ${dangling.in === 'schemas' ? 'type' : 'set'} ${JSON.stringify(dangling.type)} is not in ${path}.${dangling.in}`,
    )
  }
}

/**
 * The first reference of `index` leading nowhere — a property typed `<ns>.T`
 * or `Collection(<ns>.T)` where `T` is neither a schema nor an enumeration of
 * the index, a navigation's target or a virtual table's row type it holds no
 * schema for, a virtual table of a set `entitySetToType` does not list — with
 * its path below the index root and the table it is missing from, else
 * `undefined`.
 * Every value the index types is read by the schema it names (0.14: no value is
 * read without one), so a reference leading nowhere is a broken index, refused
 * when it is loaded rather than met in a reply. `Edm.*` types, and collections
 * of them, are no references. Own enumerable keys of `schemas` only.
 *
 * @internal
 */
export function danglingReference(
  index: MetadataIndex,
): { at: string; type: string; in: 'schemas' | 'entitySetToType' } | undefined {
  const holds = (local: string): boolean => Object.prototype.propertyIsEnumerable.call(index.schemas, local)
  // An enumeration's type is a scalar's, no schema's: a property may name it.
  const typed = (local: string): boolean => holds(local) || isEnumType(index, `${index.schemaNamespace}.${local}`)
  for (const [typeName, schema] of Object.entries(index.schemas)) {
    const found = danglingInSchema(schema, `${index.schemaNamespace}.`, typed, holds)
    if (found !== undefined) return { at: `schemas.${typeName}.${found.at}`, type: found.type, in: 'schemas' }
  }
  for (const [set, fns] of Object.entries(index.functions ?? {})) {
    // A virtual table is reached through its set: one whose set the index does not list leads nowhere.
    if (!Object.prototype.propertyIsEnumerable.call(index.entitySetToType, set)) {
      return { at: `functions.${set}`, type: set, in: 'entitySetToType' }
    }
    for (const [name, fn] of Object.entries(fns)) {
      if (!holds(fn.type)) return { at: `functions.${set}.${name}.type`, type: fn.type, in: 'schemas' }
    }
  }
  return undefined
}

/** {@link danglingReference} within one schema — its properties' types, its navigations' targets. */
function danglingInSchema(
  schema: EntitySchema,
  prefix: string,
  typed: (local: string) => boolean,
  holds: (local: string) => boolean,
): { at: string; type: string } | undefined {
  for (const [name, prop] of Object.entries(schema.properties)) {
    const inner = /^Collection\((.*)\)$/.exec(prop.type)?.[1] ?? prop.type
    if (inner.startsWith('Edm.')) continue
    // A bare local name is read as the schema's own, as `typeNameOfRef` reads it.
    if (!typed(inner.startsWith(prefix) ? inner.slice(prefix.length) : inner)) {
      return { at: `properties.${name}.type`, type: prop.type }
    }
  }
  for (const [name, nav] of Object.entries(schema.navigation ?? {})) {
    if (!holds(nav.type)) return { at: `navigation.${name}.type`, type: nav.type }
  }
  return undefined
}
