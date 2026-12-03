// packages/client/src/read-format.ts

import {
  isCompositeReference,
  schemaOfCompositeType,
  schemaOfPathSegments,
  schemaOfRef,
  schemaOfType,
  typeNameOfNavigation,
} from './schema-lookup.js'
import { MINIMALMETADATA_JSON, NOMETADATA_JSON, nonBlank } from './url-builder.js'
import type { EntitySchema, MetadataIndex } from './validate.js'

export { MINIMALMETADATA_JSON, NOMETADATA_JSON }

/** The `$select` / `$expand` of a read — the query's, or none for a single entity. */
export interface ReadShape {
  select?: readonly string[] | undefined
  expand?: readonly string[] | undefined
}

/**
 * The JSON format to read a reply of `typeName` in — `$format` and `Accept`
 * alike. In `nometadata` 1С sends a ValueStorage's `<X>_Base64Data` but
 * withholds its `<X>_Type`, so the parser could never group the two into `<X>`
 * (#289); `minimalmetadata` brings `_Type` at the price of an `odata.metadata`
 * in the root and a `<Nav>@navigationLinkUrl` per navigation in each row, both
 * dropped by the parser — measured at +5–45 % on sets with storages and up to
 * +130 % on registers, which is why it is asked for only where a storage is in
 * the reply. Without an index, or for a type it does not hold (a register
 * virtual table among them): {@link NOMETADATA_JSON}.
 *
 * A storage is in the reply where an entity of it comes back with one:
 * - the row, where its type has a storage and the `$select` is empty, holds
 *   `*` / `**`, or names a storage's base or either half;
 * - an entity an `$expand` path reaches through `EntitySchema.navigation` (`*`
 *   ending a path reaches every navigation of its level), where its type has a storage and
 *   the `$select` keeps it whole — is empty, holds a root `*` / `**`, or names
 *   the path, one of its ancestors, or `<that>/*` / `<that>/**` — or names a
 *   storage of it (`<path>/<base or half>`);
 * - a tabular part's rows (#290) — of the row or of such an entity — where its
 *   row type has a storage and the `$select` keeps the part: is empty, keeps
 *   its owner whole with its parts (`*`, the owner or an ancestor bare or with
 *   `/*`; not the owner's own `**`, which leaves tabular parts out), or names
 *   the part bare, with `/*` / `/**`, or a storage of its rows
 *   (`Товары/<base or half>`).
 * - and always where an `$expand` path goes through a reference of composite
 *   type (`Договор/Document_X/…`, #302): 1С expands it whatever type its value
 *   has, a type the EDMX does not list.
 * Where it is unclear whether 1С sends a storage, the heavier format is asked
 * for: it costs bytes, the other costs the field.
 */
export function readFormat(
  index: MetadataIndex | undefined,
  typeName: string | undefined,
  shape: ReadShape = {},
): string {
  const root = schemaOfType(index, typeName)
  if (index === undefined || root === undefined) return NOMETADATA_JSON
  const select = names(shape.select)
  if (carriesStorage(index, root, select, '')) return MINIMALMETADATA_JSON
  for (const path of names(shape.expand)) {
    const segments = path.split('/').map((s) => s.trim())
    if (expandCarriesStorage(index, root, segments, '', select)) return MINIMALMETADATA_JSON
  }
  return NOMETADATA_JSON
}

/** Whether an entity the `$expand` path `segments` reaches from `schema` comes back with a storage. */
function expandCarriesStorage(
  index: MetadataIndex,
  schema: EntitySchema,
  segments: readonly string[],
  prefix: string,
  select: readonly string[],
): boolean {
  const [segment, ...rest] = segments
  if (segment === undefined || segment === '') return false
  // A reference of composite type expanded (`Договор/Document_X/…`, #302) brings an entity of whatever type its
  // value has — 1С expands it for any, the type segment steering only what is expanded inside — and the EDMX
  // lists none of its types: whether a storage comes is unclear, so the heavier format is asked for.
  if (isCompositeReference(schema, segment)) return true
  // `*` names every navigation of its level, and only ends a path (1С allows it nowhere else): one inside a
  // path names nothing here, rather than walk every navigation at every level after it.
  if (segment === '*' && rest.length > 0) return false
  const navs = segment === '*' ? Object.keys(schema.navigation ?? {}) : [segment]
  for (const nav of navs) {
    const target = schemaOfType(index, typeNameOfNavigation(index, schema, nav))
    if (target === undefined) continue
    const path = prefix === '' ? nav : `${prefix}/${nav}`
    if (carriesStorage(index, target, select, path) || expandCarriesStorage(index, target, rest, path, select))
      return true
  }
  return false
}

/**
 * Whether the entity at `path` (`''` for the row itself, else an `$expand`
 * path) comes back with one of `schema`'s storages under `select` — its own,
 * or one of a tabular part's rows (#290): a property of type
 * `Collection(<RowType>)` whose row type has storages, kept whole by a
 * `$select` that keeps the entity whole (save a root `**`, which leaves the
 * tabular parts out), names the part bare or with `/*`, or names a storage of
 * its rows (`Товары/<base or half>`).
 */
function carriesStorage(index: MetadataIndex, schema: EntitySchema, select: readonly string[], path: string): boolean {
  if (storageAt(schema, select, path, select.length === 0 || keptWhole(select, path))) return true
  for (const [part, rows] of tabularParts(index, schema)) {
    const at = path === '' ? part : `${path}/${part}`
    const whole =
      select.length === 0 ||
      keptWhole(select, path, true) ||
      select.includes(at) ||
      select.includes(`${at}/*`) ||
      select.includes(`${at}/**`)
    if (storageAt(rows, select, at, whole)) return true
  }
  return false
}

/** Whether `schema` (at `path`) has a storage that comes back: all of them where `whole`, else one `select` names. */
function storageAt(schema: EntitySchema, select: readonly string[], path: string, whole: boolean): boolean {
  const storages = schema.valueStorages ?? []
  if (storages.length === 0) return false
  if (whole) return true
  const at = path === '' ? '' : `${path}/`
  const level = select
    .filter((n) => n.startsWith(at) && !n.slice(at.length).includes('/'))
    .map((n) => n.slice(at.length))
  return storages.some((b) => level.includes(b) || level.includes(`${b}_Base64Data`) || level.includes(`${b}_Type`))
}

/** The tabular parts of `schema` — properties typed `Collection(<a type the index holds>)` — with their row schemas. */
function tabularParts(index: MetadataIndex, schema: EntitySchema): [string, EntitySchema][] {
  const out: [string, EntitySchema][] = []
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (!prop.type.startsWith('Collection(')) continue
    const rows = schemaOfRef(index, prop.type)
    if (rows !== undefined) out.push([name, rows])
  }
  return out
}

/**
 * Whether `select` keeps the entity at `path` whole: `*`, a root `**`, or the
 * path or an ancestor named bare or with `/*` / `/**`. With `parts`, whether
 * its tabular parts come too — a `**` naming the entity itself (root `**` for
 * the row, `<path>/**` for an expanded one) leaves them out.
 */
function keptWhole(select: readonly string[], path: string, parts = false): boolean {
  if (select.includes('*')) return true
  if (select.includes('**') && !(parts && path === '')) return true
  if (path === '') return false
  const segments = path.split('/')
  for (let i = 1; i <= segments.length; i++) {
    const q = segments.slice(0, i).join('/')
    if (select.includes(q) || select.includes(`${q}/*`)) return true
    if (select.includes(`${q}/**`) && !(parts && i === segments.length)) return true
  }
  return false
}

/**
 * The names of a `$select` / `$expand` list as 1С reads them from the URL: the
 * list's entries (`nonBlank`, as the URL writes them) joined by commas, so an
 * entry holding several (`'Ref_Key,Файл'`) is several.
 */
function names(list: readonly string[] | undefined): readonly string[] {
  return nonBlank(list).flatMap((n) =>
    n
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  )
}

/**
 * A query's `$select` as it goes on the wire, where the index holds its type
 * (#286): each name as 1С reads it — an entry holding several (`'Ref_Key,Файл'`)
 * is several, each trimmed, a path's segments too — and a ValueStorage's base,
 * of the row (`Файл`), of an entity an `$expand` path reaches through
 * `EntitySchema.navigation` (`Владелец/Файл`) or through a reference of
 * composite type (`Договор/Document_X/Файл`, #302), or of a tabular part's rows
 * (`Товары/Файл`, #290), as its two halves
 * (`Файл_Base64Data`, `Файл_Type`), since 1С returns a storage only as those;
 * a name not repeated. Codegen declares the base alone, so a typed `select`
 * names it. Where an `$expand` path goes through a reference of composite type
 * (`Договор/Document_X/…`), the reference's `<P>_Type` joins a `$select` that
 * neither names it nor keeps its owner whole: the row's `<P>_Type` is the one
 * word on the type of the entity under `<P>_Expanded` (#302). `undefined` — the
 * names go as given — without an index, for a type it does not hold, or where
 * nothing but separators was selected.
 */
export function wireSelect(
  index: MetadataIndex | undefined,
  typeName: string | undefined,
  select: readonly string[] | undefined,
  expand?: readonly string[] | undefined,
): readonly string[] | undefined {
  const root = schemaOfType(index, typeName)
  if (index === undefined || root === undefined) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  const add = (n: string): void => {
    if (seen.has(n)) return
    seen.add(n)
    out.push(n)
  }
  for (const name of names(select)) {
    const segments = name.split('/').map((s) => s.trim())
    const last = segments.pop() as string
    const schema = schemaOfPathSegments(index, root, segments)
    const at = segments.length === 0 ? '' : `${segments.join('/')}/`
    if (schema?.valueStorages?.includes(last) === true) {
      add(`${at}${last}_Base64Data`)
      add(`${at}${last}_Type`)
    } else {
      add(`${at}${last}`)
    }
  }
  // A root `*` / `**` keeps every field of the row, a reference's `_Type` among them: nothing to add.
  if (out.length > 0 && !out.includes('*') && !out.includes('**')) {
    for (const { name, owner } of compositeTypeKeys(index, root, expand)) {
      // The owner named whole — bare, `/*` or `/**` — brings it; an ancestor named bare need not: `Договор` alone
      // is the reference's value, not the entity it brings.
      if (owner === '' || ![owner, `${owner}/*`, `${owner}/**`].some((n) => out.includes(n))) add(name)
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * The `<P>_Type` of each reference of composite type an `$expand` path goes
 * through — `Договор_Type` for `Договор/Document_X/…`, `Владелец/Договор_Type`
 * for `Владелец/Договор/…` — with the path of the entity that holds it.
 */
function compositeTypeKeys(
  index: MetadataIndex,
  root: EntitySchema,
  expand: readonly string[] | undefined,
): { name: string; owner: string }[] {
  const out: { name: string; owner: string }[] = []
  for (const path of names(expand)) {
    const segments = path.split('/').map((s) => s.trim())
    let schema: EntitySchema | undefined = root
    let owner = ''
    for (let i = 0; i < segments.length && schema !== undefined; i++) {
      const segment = segments[i] as string
      const at = owner === '' ? '' : `${owner}/`
      if (isCompositeReference(schema, segment)) {
        out.push({ name: `${at}${segment}_Type`, owner })
        // Inside, by the type the path names — what 1С expands further for that type.
        schema = schemaOfCompositeType(index, schema, segment, segments[i + 1])
        owner = `${at}${segment}/${segments[i + 1]}`
        i++
      } else {
        schema = schemaOfType(index, typeNameOfNavigation(index, schema, segment))
        owner = `${at}${segment}`
      }
    }
  }
  return out
}
