import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isDateMode, isInt64Mode } from './connection.js'
import { MetadataError } from './errors.js'
import type { MetadataIndex } from './validate.js'

/**
 * Runtime-validate an already-parsed `MetadataIndex` value — the pure core of
 * `loadMetadataIndex` for index data that does not come from a file: a cache
 * entry (`JSON.parse` of a stored `fetchMetadataIndex` result), an HTTP
 * response, or any other transport.
 *
 * Validates structural shape: `schemaNamespace`, `schemas`, `entitySetToType`,
 * optional `shape`, optional `enums`, optional `functions` — and that every `entitySetToType` value
 * names a type `schemas` holds as its own key (an inherited name such as
 * `constructor` is none). Mismatches throw `MetadataError` with a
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

/**
 * Load and runtime-validate a `__metadata.json` file (codegen-emitted, or any
 * file with the same structure). `readFile` + `JSON.parse` +
 * {@link parseMetadataIndex}.
 *
 * @public
 */
export async function loadMetadataIndex(input: string | URL): Promise<MetadataIndex> {
  let path: string
  if (typeof input === 'string') {
    path = input
  } else {
    try {
      path = fileURLToPath(input)
    } catch (e) {
      throw new MetadataError(`Invalid URL input (expected file: scheme): ${input.toString()}`, { cause: e })
    }
  }
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (e) {
    throw new MetadataError(`Failed to read ${path}`, { cause: e })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new MetadataError(`Invalid JSON in ${path}`, { cause: e })
  }
  return parseMetadataIndex(parsed, path)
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
  if (v.maxLength !== undefined && typeof v.maxLength !== 'number')
    fail(filePath, `${path}.maxLength`, 'number', v.maxLength)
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
  if (v.navigation !== undefined) {
    assertPlainObject(v.navigation, filePath, `${path}.navigation`)
    for (const [name, nav] of Object.entries(v.navigation))
      assertNavigationSchema(nav, filePath, `${path}.navigation.${name}`)
  }
}

/**
 * A navigation entry's shape. A `type` naming no schema of the index is no refusal: the expanded value reads
 * schema-less (`schema-lookup.ts`), and one dangling navigation is no reason to fail the whole index.
 */
function assertNavigationSchema(v: unknown, filePath: string, path: string): void {
  assertPlainObject(v, filePath, path)
  assertString(v.type, filePath, `${path}.type`)
  if (v.collection !== undefined && v.collection !== true) fail(filePath, `${path}.collection`, 'true', v.collection)
}

/**
 * The virtual tables' row types — by set, then by function, each `{ type }`. A `type` naming no schema of the
 * index is no refusal, as a navigation's is not: those rows read schema-less.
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

function assertDataShape(v: unknown, filePath: string, path: string): void {
  assertPlainObject(v, filePath, path)
  // The values `validateConnection` takes in a connection's `shape` (`isInt64Mode` / `isDateMode`).
  const i64 = v.int64Mode
  if (i64 !== undefined && !isInt64Mode(i64)) {
    fail(filePath, `${path}.int64Mode`, "'number' | 'bigint' | 'string'", i64)
  }
  const dm = v.dateMode
  if (dm !== undefined && !isDateMode(dm)) {
    fail(filePath, `${path}.dateMode`, "'date' | 'string'", dm)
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
    // Every reader looks a set's schema up by this name; one `schemas` lacks leaves the set schema-less
    // at best — an inherited name (`constructor`) would hand the reader `Object` for a schema. Enumerable
    // own keys only: those are the schemas the loop above validated.
    if (!Object.prototype.propertyIsEnumerable.call(v.schemas, type)) {
      throw new MetadataError(
        `Invalid metadata at ${filePath} ${path}.entitySetToType.${name}: ` +
          `type ${JSON.stringify(type)} is not in ${path}.schemas`,
      )
    }
  }
  if (v.shape !== undefined) assertDataShape(v.shape, filePath, `${path}.shape`)
  if (v.enums !== undefined) assertEnumCatalog(v.enums, filePath, `${path}.enums`)
  if (v.functions !== undefined) assertFunctions(v.functions, filePath, `${path}.functions`)
}
