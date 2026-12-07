// packages/client/src/schema-lookup.ts

import { setOwn } from './own-key.js'
import type { EntitySchema, MetadataIndex } from './validate.js'

/**
 * The one rule for finding a schema in a `MetadataIndex` — the read path
 * (`parser.ts`), the write path (`v3-client.ts`, `write-transform.ts`) and the
 * filter DSL (`v3-query.ts`, `query/filter-internal.ts`) all look it up here.
 *
 * Own keys only: `schemas` and `entitySetToType` are plain objects (a revived
 * cache, a built index, or one a caller assembled), so an
 * inherited name — `constructor`, `toString`, `__proto__` — names no entity
 * set and no type. A name the index does not hold resolves to `undefined`:
 * the caller decides what that is — a request refused before it goes
 * (`query/schema-check.ts`), a reply that breaks the schema (`ParseError`) —
 * and never reads on without a schema.
 *
 * Reached through `@1c-odata/client/internal` (the MCP schema tools look
 * names up by it too), so these functions carry no internal tag: `stripInternal`
 * would drop them from that entrypoint's types.
 */
export function schemaOfType(index: MetadataIndex, typeName: string | undefined): EntitySchema | undefined {
  if (typeName === undefined || !Object.hasOwn(index.schemas, typeName)) return undefined
  return index.schemas[typeName]
}

/**
 * The EntityType local name of `entitySet` — `undefined` for
 * a set the index does not list (a virtual-table path such as
 * `Register_X/SliceLast()` among them: {@link typeNameOfPath} reads those), or
 * for a set whose type it holds no schema for.
 */
export function typeNameOfSet(index: MetadataIndex, entitySet: string): string | undefined {
  if (!Object.hasOwn(index.entitySetToType, entitySet)) return undefined
  const typeName = index.entitySetToType[entitySet]
  return schemaOfType(index, typeName) !== undefined ? typeName : undefined
}

/**
 * The EntityType schema of `entitySet` — {@link typeNameOfSet}, then its schema.
 */
export function schemaOfSet(index: MetadataIndex, entitySet: string): EntitySchema | undefined {
  return schemaOfType(index, typeNameOfSet(index, entitySet))
}

/**
 * The type of the rows a read path returns — an entity set (`Catalog_X`, as
 * {@link typeNameOfSet}), or a read function bound to one, a register's
 * virtual table: `<Set>/<Function>`, `<Set>/<Function>()` or
 * `<Set>/<Function>(<arguments>)` — the call ending the path, its quoted
 * literals holding anything — by {@link typeNameOfFunction} (#300).
 * `undefined` for a path of any other shape (a segment after the call among
 * them), and wherever `typeNameOfFunction` answers it; a non-string path names
 * nothing either.
 */
export function typeNameOfPath(index: MetadataIndex, path: string): string | undefined {
  if (typeof path !== 'string') return undefined
  const parts = readPathParts(index, path)
  if (parts.kind === 'set') return typeNameOfSet(index, parts.set)
  return parts.kind === 'call' ? typeNameOfFunction(index, parts.set, parts.fn) : undefined
}

/**
 * A read path taken apart — the one rule every reader of a path goes by
 * ({@link typeNameOfPath}, the check that names what a path lacks, the key of
 * a checked read; #407):
 *
 * - `set` — an entity set: a path with no `/`, or one the index lists whole
 *   (a `/` in it or not);
 * - `call` — a read function bound to the set before the first `/`, a
 *   register's virtual table: `<Set>/<Function>`, `<Set>/<Function>()` or
 *   `<Set>/<Function>(<arguments>)`, the call ending the path
 *   ({@link functionOfPath}); `args` its arguments
 *   ({@link functionArgsOfPath}), `{}` for none;
 * - `other` — anything else after the first `/` (a segment after the call
 *   among them); `set` the part before it.
 */
export type ReadPathParts =
  | { kind: 'set'; set: string }
  | { kind: 'call'; set: string; fn: string; args: Record<string, string> }
  | { kind: 'other'; set: string }

/** `path` taken apart by the rule of {@link ReadPathParts}. */
export function readPathParts(index: MetadataIndex, path: string): ReadPathParts {
  const slash = path.indexOf('/')
  if (slash < 0 || Object.hasOwn(index.entitySetToType, path)) return { kind: 'set', set: path }
  const set = path.slice(0, slash)
  const rest = path.slice(slash + 1)
  const fn = functionOfPath(rest)
  return fn === undefined ? { kind: 'other', set } : { kind: 'call', set, fn, args: functionArgsOfPath(rest) ?? {} }
}

/**
 * The type of the rows the read function `fn` bound to `entitySet` returns —
 * `MetadataIndex.functions` — where the index holds a schema for it.
 * `undefined` for a function the index does not record, or a row type it
 * holds no schema for. Own keys only, as everywhere here.
 */
export function typeNameOfFunction(index: MetadataIndex, entitySet: string, fn: string): string | undefined {
  const functions: unknown = index.functions
  if (typeof functions !== 'object' || functions === null || !Object.hasOwn(functions, entitySet)) return undefined
  const fns: unknown = (functions as Record<string, unknown>)[entitySet]
  if (typeof fns !== 'object' || fns === null || !Object.hasOwn(fns, fn)) return undefined
  const typeName = (fns as Record<string, { type?: unknown } | undefined>)[fn]?.type
  return typeof typeName === 'string' && schemaOfType(index, typeName) !== undefined ? typeName : undefined
}

/**
 * The function a path segment calls — `F`, `F()` or `F(<arguments>)` with the
 * call ending the segment — else `undefined`. A `'…'` literal in the
 * arguments may hold `(`, `)` or `/` (`''` is a quote inside one).
 */
export function functionOfPath(rest: string): string | undefined {
  const open = rest.indexOf('(')
  const name = open < 0 ? rest : rest.slice(0, open)
  if (name === '' || name.includes('/')) return undefined
  if (open < 0) return name
  let depth = 0
  let quoted = false
  for (let i = open; i < rest.length; i++) {
    const c = rest[i]
    if (quoted) {
      if (c === "'") {
        if (rest[i + 1] === "'") i++
        else quoted = false
      }
    } else if (c === "'") {
      quoted = true
    } else if (c === '(') {
      depth++
    } else if (c === ')') {
      depth--
      if (depth === 0) return i === rest.length - 1 ? name : undefined
    }
  }
  return undefined
}

/**
 * The arguments of the call ending a path segment — `F(Name='v',Other=1)` →
 * `{ Name: 'v', Other: '1' }`: a `'…'` literal unquoted (`''` a quote inside
 * one, a `,` or `)` in it kept), any other value as written, trimmed.
 * `undefined` where the segment is no call ({@link functionOfPath}); `{}` for
 * `F` or `F()`. A name given twice keeps its last value.
 */
export function functionArgsOfPath(rest: string): Record<string, string> | undefined {
  if (functionOfPath(rest) === undefined) return undefined
  const open = rest.indexOf('(')
  const out: Record<string, string> = {}
  if (open < 0) return out
  const body = rest.slice(open + 1, -1)
  let name = ''
  let value = ''
  let inValue = false
  let quoted = false
  // A literal that is the whole value is unquoted; one inside it (`datetime'…'`) is kept as written.
  let raw = false
  let literal = false
  let depth = 0
  const flush = (): void => {
    const n = name.trim()
    if (n !== '') setOwn(out, n, literal ? value : value.trim())
    name = ''
    value = ''
    inValue = false
    literal = false
  }
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (quoted) {
      if (c === "'" && body[i + 1] === "'") {
        value += raw ? "''" : "'"
        i++
      } else if (c === "'") {
        quoted = false
        if (raw) value += "'"
      } else {
        value += c
      }
    } else if (c === "'" && inValue) {
      quoted = true
      raw = literal || value.trim() !== ''
      if (raw) value += "'"
      else {
        literal = true
        value = ''
      }
    } else if (c === ',' && depth === 0) {
      flush()
    } else if (c === '=' && !inValue) {
      inValue = true
    } else {
      if (c === '(') depth++
      if (c === ')') depth--
      if (inValue) value += c
      else name += c
    }
  }
  flush()
  return out
}

/**
 * The schema of the rows a read path returns — {@link typeNameOfPath}, then
 * its schema.
 */
export function schemaOfPath(index: MetadataIndex, path: string): EntitySchema | undefined {
  return schemaOfType(index, typeNameOfPath(index, path))
}

/**
 * The local type name a declared property type refers to — `<ns>.Foo` or
 * `Collection(<ns>.Foo)` → `Foo` — where the index holds a schema for it.
 * `undefined` for a primitive (`Edm.*`, `Collection(Edm.*)`), or a type absent
 * from the index — never another type's schema.
 */
export function typeNameOfRef(index: MetadataIndex, typeRef: string | undefined): string | undefined {
  if (typeRef === undefined) return undefined
  let t = typeRef
  if (t.startsWith('Collection(') && t.endsWith(')')) t = t.slice('Collection('.length, -1)
  if (t.startsWith('Edm.')) return undefined
  const prefix = `${index.schemaNamespace}.`
  const local = t.startsWith(prefix) ? t.slice(prefix.length) : t
  return schemaOfType(index, local) !== undefined ? local : undefined
}

/**
 * Whether the declared type `typeRef` (`<ns>.E`, or `Collection(<ns>.E)`)
 * names an enumeration of the index (`MetadataIndex.enums`) — a scalar value,
 * read and written as it is. Own keys only.
 */
export function isEnumType(index: MetadataIndex, typeRef: string): boolean {
  let t = typeRef
  if (t.startsWith('Collection(') && t.endsWith(')')) t = t.slice('Collection('.length, -1)
  const prefix = `${index.schemaNamespace}.`
  const local = t.startsWith(prefix) ? t.slice(prefix.length) : t
  const enums: unknown = index.enums
  return typeof enums === 'object' && enums !== null && Object.hasOwn(enums, local)
}

/**
 * The schema a declared property type refers to — {@link typeNameOfRef}, then
 * its schema.
 */
export function schemaOfRef(index: MetadataIndex, typeRef: string | undefined): EntitySchema | undefined {
  return schemaOfType(index, typeNameOfRef(index, typeRef))
}

/**
 * The local type name the navigation property `name` of `schema` brings on
 * `$expand`, where the index holds a schema for it — own keys only, as
 * everywhere here. `undefined` for a name the schema does not list as a
 * navigation, or for a target the index holds no schema for.
 */
export function typeNameOfNavigation(
  index: MetadataIndex,
  schema: EntitySchema | undefined,
  name: string,
): string | undefined {
  const navigation = schema?.navigation
  if (navigation === undefined || !Object.hasOwn(navigation, name)) return undefined
  const typeName = navigation[name]?.type
  return schemaOfType(index, typeName) !== undefined ? typeName : undefined
}

/**
 * The schema a path segment leads to from `schema` — in a `$select` such as
 * `Владелец/Файл` or `Товары/Файл`: a navigation's target, else a tabular
 * part's row type (a property typed `Collection(<a type the index holds>)`),
 * else a complex value's type (a property typed `<a type the index holds>`).
 * `undefined` where it is none. Own keys only, as everywhere here.
 */
export function schemaOfSegment(
  index: MetadataIndex,
  schema: EntitySchema | undefined,
  segment: string,
): EntitySchema | undefined {
  const target = schemaOfType(index, typeNameOfNavigation(index, schema, segment))
  if (target !== undefined || schema === undefined || !Object.hasOwn(schema.properties, segment)) return target
  return schemaOfRef(index, schema.properties[segment]?.type)
}

/**
 * Whether `name` is a reference of composite type in `schema` — what 1С
 * declares as two properties, `<name>` and its dispatch property
 * `<name>_Type` (both `Edm.String`), and no navigation: the type its value
 * refers to is named per row, `<ns>.<Type>` in `<name>_Type`. A ValueStorage
 * base, whose `_Type` is a content type, is none; nor is a name the schema
 * lists as a navigation. Own keys only.
 */
export function isCompositeReference(schema: EntitySchema | undefined, name: string): boolean {
  if (schema === undefined || schema.valueStorages?.includes(name) === true) return false
  if (schema.navigation !== undefined && Object.hasOwn(schema.navigation, name)) return false
  const { properties } = schema
  const typeKey = `${name}_Type`
  return (
    Object.hasOwn(properties, name) &&
    Object.hasOwn(properties, typeKey) &&
    properties[name]?.type === 'Edm.String' &&
    properties[typeKey]?.type === 'Edm.String'
  )
}

/**
 * The schema a path reaches through a reference of composite type — 1С's
 * `<reference>/<Type>` (`Договор/Document_ДоговорНайма`, docs 17.4.6.4): the
 * schema of `typeSegment` where `reference` is a composite reference of
 * `schema` ({@link isCompositeReference}) and the index holds that type
 * (#302). `undefined` otherwise.
 */
export function schemaOfCompositeType(
  index: MetadataIndex,
  schema: EntitySchema | undefined,
  reference: string,
  typeSegment: string | undefined,
): EntitySchema | undefined {
  if (typeSegment === undefined || !isCompositeReference(schema, reference)) return undefined
  return schemaOfType(index, typeSegment)
}

/**
 * The schema each segment of a `$select` / `$expand` path prefix leads to from
 * `schema`, a composite reference taking its type segment with it
 * (`Договор/Document_X/Файл` — `Договор`, `Document_X` → `Document_X`): a
 * navigation's target, a tabular part's rows ({@link schemaOfSegment}), or a
 * composite reference's type ({@link schemaOfCompositeType}). `undefined`
 * where a segment leads nowhere the index knows.
 */
export function schemaOfPathSegments(
  index: MetadataIndex,
  schema: EntitySchema | undefined,
  segments: readonly string[],
): EntitySchema | undefined {
  let at = schema
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] as string
    const composite = schemaOfCompositeType(index, at, segment, segments[i + 1])
    if (composite !== undefined) {
      at = composite
      i++
    } else {
      at = schemaOfSegment(index, at, segment)
    }
    if (at === undefined) return undefined
  }
  return at
}
