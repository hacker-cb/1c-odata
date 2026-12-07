// packages/client/src/query/schema-check.ts

import { InvalidArgumentError, type SchemaNamePlace, UnknownSchemaNameError } from '../errors.js'
import {
  isCompositeReference,
  readPathParts,
  schemaOfRef,
  schemaOfType,
  typeNameOfPath,
  typeNameOfRef,
} from '../schema-lookup.js'
import type { EntitySchema, MetadataIndex } from '../validate.js'

/**
 * Every name a request carries is checked here, against the client's current
 * schema, before the request: the path it goes to ({@link requirePathSchema},
 * {@link requireSetSchema}) and the names of a query ({@link checkQueryNames}).
 * A name the schema does not hold is an {@link UnknownSchemaNameError}; the
 * schema is never refreshed for it, and no request goes.
 */

/** When each index a client reads by was loaded — `Schema.loadedAt` — for the error to tell. */
const loadedAtOf = new WeakMap<object, number>()

/**
 * Note when `index` was loaded — a `SchemaSource` snapshot's `loadedAt`, or
 * the time a client was given an index of its own. The first note stands: one
 * index object is one schema.
 *
 * @internal
 */
export function noteSchemaLoadedAt(index: MetadataIndex, loadedAt: number): void {
  if (!loadedAtOf.has(index)) loadedAtOf.set(index, loadedAt)
}

/**
 * The schema of a path a request goes to — an entity set (`Catalog_X`), or a
 * read function bound to one, a register's virtual table
 * (`AccumulationRegister_X/Balance(…)`, #300) — with its type's local name.
 *
 * The one check every read and write makes before its request: a path whose
 * type the index does not hold is refused and no request goes — without a
 * schema no value of the reply can be read and none of a body written (0.14:
 * the schema is required). The index is the client's current one; it is never
 * refreshed here.
 *
 * @throws UnknownSchemaNameError — the index holds no entity set of that name,
 *   or no virtual table of that name for the set (`place: 'entitySet'`).
 * @throws InvalidArgumentError — the path is no string, or of a shape no
 *   entity set and no virtual table has (`argument: 'entitySet'`).
 * @internal
 */
export function requirePathSchema(
  index: MetadataIndex,
  path: string,
  loadedAt?: number,
): { typeName: string; schema: EntitySchema } {
  const typeName = typeNameOfPath(index, path)
  const schema = schemaOfType(index, typeName)
  if (typeName === undefined || schema === undefined) throw pathError(index, path, loadedAt)
  return { typeName, schema }
}

/**
 * {@link requirePathSchema} for a write, or a read of one entity by its key
 * (`entity(set, key)`, its streams): the path must be an entity set — a
 * virtual table (`<Set>/<Function>(…)`) is read-only and has no entity to
 * address, so either is an `InvalidArgumentError` (`argument: 'entitySet'`)
 * before any request.
 *
 * @throws UnknownSchemaNameError — the index holds no entity set of that name.
 * @throws InvalidArgumentError — the path is a virtual table.
 * @internal
 */
export function requireSetSchema(
  index: MetadataIndex,
  entitySet: string,
  loadedAt?: number,
): { typeName: string; schema: EntitySchema } {
  const found = requirePathSchema(index, entitySet, loadedAt)
  if (!Object.hasOwn(index.entitySetToType, entitySet)) {
    throw new InvalidArgumentError(
      `${JSON.stringify(entitySet)} is a virtual table — read-only, with no entity to address by key: a write or an entity's read goes to an entity set`,
      { argument: 'entitySet', received: entitySet },
    )
  }
  return found
}

/** Why `path` has no schema: its set, or its virtual table, unknown — or a shape neither has. */
function pathError(index: MetadataIndex, path: unknown, loadedAt: number | undefined): InvalidArgumentError {
  if (typeof path !== 'string') {
    return new InvalidArgumentError(
      `A ${typeof path} is not in the schema: an entity set or virtual table is named by a string`,
      { argument: 'entitySet', received: path },
    )
  }
  const parts = readPathParts(index, path)
  const { set } = parts
  if (!Object.hasOwn(index.entitySetToType, set)) {
    return unknownName(index, loadedAt, {
      entitySet: path,
      place: 'entitySet',
      path,
      segment: set,
      owner: undefined,
      what: 'no entity set',
      candidates: Object.keys(index.entitySetToType),
      tails: true,
    })
  }
  if (parts.kind === 'call') {
    const { fn } = parts
    // An index of another shape (`functions: null`, an entry that is no object) holds no table: never a TypeError.
    const functions: unknown = index.functions
    const entry: unknown =
      typeof functions === 'object' && functions !== null && Object.hasOwn(functions, set)
        ? (functions as Record<string, unknown>)[set]
        : undefined
    const fns = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : undefined
    if (fns === undefined || !Object.hasOwn(fns, fn)) {
      return unknownName(index, loadedAt, {
        entitySet: path,
        place: 'entitySet',
        path,
        segment: fn,
        owner: set,
        what: 'no virtual table',
        candidates: Object.keys(fns ?? {}),
      })
    }
  }
  return new InvalidArgumentError(
    `${JSON.stringify(path)} is not in the schema: no entity set and no virtual table <Set>/<Function>(…) of that shape — ` +
      'check the path, or refresh the schema if the base gained it',
    { argument: 'entitySet', received: path },
  )
}

/**
 * A field of the filter DSL a query used — `f.X`, `f['A/B']`, a lambda's field
 * of a tabular part — by its path from the query's rows. `collection`: the
 * operand of `any()` / `all()`, which must be a tabular part.
 *
 * @internal
 */
export interface FilterFieldUse {
  readonly path: string
  readonly collection?: boolean
  /**
   * The schema and rows the DSL wrote the field's literals by (none for a
   * builder with no schema; held weakly), and the type it gave the field there.
   */
  readonly built?: {
    readonly index: WeakRef<MetadataIndex> | undefined
    readonly rows: WeakRef<EntitySchema> | undefined
    readonly type: string | undefined
  }
}

/**
 * The names of a query to check against the schema of its rows.
 *
 * @internal
 */
export interface QueryNames {
  readonly select?: readonly string[] | undefined
  readonly orderBy?: readonly { readonly field: string }[] | undefined
  readonly expand?: readonly string[] | undefined
  readonly filter?: readonly FilterFieldUse[] | undefined
}

/**
 * Check the names of a query to `entitySet` — its `$select`, `$orderby`,
 * `$expand` and the fields its filter DSL used — against `schema` (the rows'
 * schema, `typeName` its type) in `index`, the client's current one. A list
 * entry is read as 1С reads the URL: an entry holding several names
 * (`'Ref_Key,Код'`) is several, each trimmed, a path's segments too.
 *
 * - A path walks from the rows: through a navigation to its target, a tabular
 *   part to its rows, a reference of composite type with its type segment
 *   (`Договор/Document_X/…`, #302) to that type — whichever types the
 *   reference may hold, EDMX does not say, so any type of the index passes.
 *   Where a segment leads to a type the index holds no schema for, the rest of
 *   the path is not checked.
 * - `$select` ends in a property, a ValueStorage's base, a navigation, `*` or
 *   `**` (or a composite reference's type segment, naming that entity);
 *   `$orderby` and a filter field end in a property; `$expand` in a
 *   navigation, a tabular part, a composite reference (bare, or with its type
 *   segment) or `*`; the operand of `any()` / `all()` in a tabular part.
 * - A virtual table's parameters (`Condition`, …) and `raw()` filter text are
 *   none of these: they are not checked.
 *
 * @throws UnknownSchemaNameError — the first name the schema does not hold.
 * @internal
 */
export function checkQueryNames(
  index: MetadataIndex,
  entitySet: string,
  root: { typeName: string; schema: EntitySchema },
  names: QueryNames,
  loadedAt?: number,
): void {
  const at = { ...root, loadedAt }
  for (const name of listNames(names.select)) checkPath(index, entitySet, at, '$select', name, true)
  for (const { field } of names.orderBy ?? []) checkPath(index, entitySet, at, '$orderby', String(field), true)
  for (const name of listNames(names.expand)) checkPath(index, entitySet, at, '$expand', name, true)
  for (const use of names.filter ?? []) {
    checkPath(index, entitySet, at, use.collection === true ? 'collection' : 'filter', use.path, false)
  }
}

/** A list of `$select` / `$expand` names as 1С reads them: comma-separated entries split, trimmed, blanks dropped. */
function listNames(list: readonly string[] | undefined): string[] {
  if (list === undefined) return []
  // Read as the URL builder reads it (`nonBlank`): whatever an entry is, its string goes on the wire.
  return list
    .map((n) => String(n ?? ''))
    .flatMap((n) => n.split(','))
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

type Walk = SchemaNamePlace | 'collection'

/** Check one path of a query from its rows' schema; see {@link checkQueryNames} for the rules. */
function checkPath(
  index: MetadataIndex,
  entitySet: string,
  root: { typeName: string; schema: EntitySchema; loadedAt: number | undefined },
  walk: Walk,
  path: string,
  trim: boolean,
): void {
  if (typeof path !== 'string') return
  const loadedAt = root.loadedAt
  const place: SchemaNamePlace = walk === 'collection' ? 'filter' : walk
  const segments = path.split('/').map((s) => (trim ? s.trim() : s))
  // `rows`: the level is a tabular part's rows — no presentation fields there (docs 17.4).
  const cursor = { at: root.schema, owner: root.typeName, rows: false }
  const fail = (segment: string, what: string, candidates: Iterable<string>, owner = cursor.owner) =>
    unknownName(index, loadedAt, { entitySet, place, path, segment, owner, what, candidates })
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] as string
    if (i === segments.length - 1) {
      if (!endsWell(cursor.at, segment, walk, cursor.rows, cursor.owner))
        throw fail(segment, ending(walk), levelNames(cursor.at, walk))
      return
    }
    let next: Level
    if (isCompositeReference(cursor.at, segment)) {
      // A reference of composite type goes on through its type segment — any type the index holds.
      const reference = `${cursor.owner}.${segment}`
      i++
      next = compositeLevel(index, segments[i] as string, i === segments.length - 1, walk, (s, w, c) =>
        fail(s, w, c, reference),
      )
    } else {
      next = nextLevel(index, cursor.at, segment)
      if (next === 'none')
        throw fail(segment, 'no navigation, tabular part or composite reference', pathNames(cursor.at))
    }
    if (next === 'none' || next === 'end') return
    cursor.at = next.schema
    cursor.owner = next.typeName
    cursor.rows = next.rows === true
  }
}

/** Where a step of a path leads: a type's schema, nowhere (`'none'`), or past what can be checked (`'end'`). */
type Level = { schema: EntitySchema; typeName: string; rows?: true } | 'none' | 'end'

/**
 * The step through a reference of composite type to its type segment `typeSegment` — any type the index holds.
 * Ending the path, it names the entity the reference brings: a `$select` or `$expand` may end so.
 */
function compositeLevel(
  index: MetadataIndex,
  typeSegment: string,
  last: boolean,
  walk: Walk,
  fail: (segment: string, what: string, candidates: Iterable<string>) => UnknownSchemaNameError,
): Level {
  const schema = schemaOfType(index, typeSegment)
  if (schema === undefined) throw fail(typeSegment, 'no type', Object.keys(index.schemas))
  if (!last) return { schema, typeName: typeSegment }
  if (walk === '$select' || walk === '$expand') return 'end'
  throw fail(typeSegment, ending(walk), [])
}

/** What follows `segment` of `at` in a path: the schema of a navigation's target or a tabular part's rows. */
function nextLevel(index: MetadataIndex, at: EntitySchema, segment: string): Level {
  const navigation = at.navigation
  if (navigation !== undefined && Object.hasOwn(navigation, segment)) {
    const typeName = navigation[segment]?.type
    const schema = schemaOfType(index, typeName)
    return schema === undefined || typeName === undefined ? 'end' : { schema, typeName }
  }
  if (Object.hasOwn(at.properties, segment)) {
    // A tabular part to its rows, a complex value (`ValueType/NumberQualifiers`) to its type; a primitive — or a
    // collection of them — has nothing under it.
    const type = at.properties[segment]?.type ?? ''
    const item = /^Collection\((.*)\)$/.exec(type)?.[1] ?? type
    if (item.startsWith('Edm.')) return 'none'
    const typeName = typeNameOfRef(index, type)
    const schema = schemaOfRef(index, type)
    if (schema !== undefined && typeName !== undefined) {
      return type.startsWith('Collection(') ? { schema, typeName, rows: true } : { schema, typeName }
    }
    // An enumeration is a scalar; any other type the index does not hold is past what can be checked.
    return index.enums !== undefined && Object.hasOwn(index.enums, localName(item)) ? 'none' : 'end'
  }
  return 'none'
}

/** The local name of a type reference — `<ns>.T` → `T`. */
function localName(type: string): string {
  return type.slice(type.lastIndexOf('.') + 1)
}

/** The suffix of a presentation field — `<field>____Presentation` (four `_`), docs 17.4. */
const PRESENTATION = '____Presentation'

/**
 * Whether `segment` is a presentation field of `at`, which 1С reads in a
 * `$select` but `$metadata` leaves out (docs 17.4, «____Presentation»): the
 * entity's own `Presentation`, `*____Presentation` (every field's), or
 * `<field>____Presentation` of a field or navigation `at` holds. The parser
 * reads a reply's presentation fields by the same rule (#370).
 *
 * @internal
 */
export function presentation(at: EntitySchema, segment: string): boolean {
  if (segment === 'Presentation' || segment === `*${PRESENTATION}`) return true
  if (!segment.endsWith(PRESENTATION)) return false
  const base = segment.slice(0, -PRESENTATION.length)
  if (at.navigation !== undefined && Object.hasOwn(at.navigation, base)) return true
  // Not of a tabular part, nor of a ValueStorage (docs 17.4: «не поддерживается для табличных частей и
  // реквизитов типа ХранилищеЗначения»).
  const type = Object.hasOwn(at.properties, base) ? at.properties[base]?.type : undefined
  if (type === undefined || type.startsWith('Collection(') || type === 'Edm.Stream') return false
  return !(at.valueStorages ?? []).some((b) => base === b || base === `${b}_Base64Data` || base === `${b}_Type`)
}

/** Whether `segment` may end a path of `walk` at `at`. */
function endsWell(at: EntitySchema, segment: string, walk: Walk, rows = false, owner?: string): boolean {
  const property = Object.hasOwn(at.properties, segment)
  const navigation = at.navigation !== undefined && Object.hasOwn(at.navigation, segment)
  // A tabular part — a collection of a type, never of primitives (`Collection(Edm.String)`), which has no rows.
  const type = property ? (at.properties[segment]?.type ?? '') : ''
  const collection = type.startsWith('Collection(') && !type.startsWith('Collection(Edm.')
  switch (walk) {
    case '$select':
      return (
        segment === '*' ||
        segment === '**' ||
        property ||
        navigation ||
        at.valueStorages?.includes(segment) === true ||
        (!rows && presentation(at, segment))
      )
    case '$expand':
      // `*` expands a subconto type too, which the schema cannot read (#370): refused where the level has one.
      if (segment === '*') return subcontoKeys(owner, at).length === 0
      return navigation || collection || isCompositeReference(at, segment)
    case 'collection':
      return collection
    default:
      return property
  }
}

/** What the end of a path of `walk` must be — for the message. */
function ending(walk: Walk): string {
  switch (walk) {
    case '$select':
      return 'no field'
    case '$expand':
      return 'no navigation, tabular part or composite reference'
    case 'collection':
      return 'no tabular part'
    default:
      return 'no field'
  }
}

/** The names a path of `walk` may end in at `at` — the candidates of similar names. */
function levelNames(at: EntitySchema, walk: Walk): string[] {
  switch (walk) {
    case '$select':
      return [...Object.keys(at.properties), ...Object.keys(at.navigation ?? {}), ...(at.valueStorages ?? [])]
    case '$expand':
      return pathNames(at)
    case 'collection':
      return Object.keys(at.properties).filter((n) => {
        const type = at.properties[n]?.type ?? ''
        return type.startsWith('Collection(') && !type.startsWith('Collection(Edm.')
      })
    default:
      return Object.keys(at.properties)
  }
}

/** The names a path goes on through at `at`: navigations, tabular parts, complex values, composite references. */
function pathNames(at: EntitySchema): string[] {
  return [
    ...Object.keys(at.navigation ?? {}),
    ...Object.keys(at.properties).filter((n) => {
      const type = at.properties[n]?.type ?? ''
      const item = /^Collection\((.*)\)$/.exec(type)?.[1] ?? type
      return !item.startsWith('Edm.') || isCompositeReference(at, n)
    }),
  ]
}

interface UnknownName {
  entitySet: string
  place: SchemaNamePlace
  path: string
  segment: string
  owner: string | undefined
  /** `'no field'`, `'no entity set'`, … — what the owner lacks. */
  what: string
  candidates: Iterable<string>
  /** Compare entity-set names by their tail too (`Валюты` → `Catalog_Валюты`). */
  tails?: boolean
}

function unknownName(index: MetadataIndex, given: number | undefined, u: UnknownName): UnknownSchemaNameError {
  const suggestions = similarNames(u.segment, u.candidates, u.tails === true)
  // The call's own snapshot's where it says; else the first one noted for the index.
  const loadedAt = given ?? loadedAtOf.get(index)
  const when =
    loadedAt === undefined || !Number.isFinite(new Date(loadedAt).getTime())
      ? ''
      : `; schema loaded ${new Date(loadedAt).toISOString()}`
  const lacks = `${u.owner === undefined ? 'the schema' : u.owner} has ${u.what} ${JSON.stringify(u.segment)}`
  const head =
    u.place === 'entitySet'
      ? `${JSON.stringify(u.path)} is not in the schema: ${lacks}${when === '' ? '' : ` (${when.slice(2)})`}`
      : `Unknown name in ${u.place} ${JSON.stringify(u.path)} of ${JSON.stringify(u.entitySet)}: ${lacks}${
          when === '' ? '' : ` (${when.slice(2)})`
        }`
  const message =
    head +
    (suggestions.length > 0 ? `. Similar: ${suggestions.join(', ')}` : '') +
    subcontoHint(index, u) +
    '. A name the base gained since the schema was loaded is known after SchemaSource.refresh(), or a restart'
  return new UnknownSchemaNameError(message, {
    entitySet: u.entitySet,
    place: u.place,
    path: u.path,
    segment: u.segment,
    owner: u.owner,
    suggestions,
    schemaLoadedAt: loadedAt,
  })
}

/**
 * The hint for a subconto type expanded on an accounting register's `ExtDimensions` / `RecordsWithExtDimensions`
 * row — `Type`, `ExtDimensionType{Dr,Cr}N` (#370), or `*`, which expands them too: 1С expands it, but its EDMX
 * links no subconto type to the row, so the schema cannot read it. Only where the row has the name's `_Key` and
 * no navigation of it; `''` otherwise.
 */
function subcontoHint(index: MetadataIndex, u: UnknownName): string {
  if (u.place !== '$expand' && u.place !== '$select') return ''
  const owner = schemaOfType(index, u.owner)
  if (owner === undefined) return ''
  const keys = subcontoKeys(u.owner, owner)
  const read = (names: string[]) =>
    `select ${names.map((k) => JSON.stringify(k)).join(', ')} and read the ChartOfCharacteristicTypes_* set of the subconto types by ${names.length > 1 ? 'them' : 'it'}`
  if (u.segment === '*' && u.place === '$expand' && keys.length > 0) {
    return `; "*" expands the subconto type ${keys.map((k) => JSON.stringify(k.slice(0, -'_Key'.length))).join(', ')} too, which 1С's EDMX links no type to: name the navigations to expand instead, and ${read(keys)}`
  }
  if (!keys.includes(`${u.segment}_Key`)) return ''
  return `; a subconto type is not expanded — 1С's EDMX links no type to ${JSON.stringify(u.segment)}: ${read([`${u.segment}_Key`])}`
}

/**
 * The subconto-type keys of an accounting register's subconto row — `ExtDimensions`' `Type_Key`,
 * `RecordsWithExtDimensions`' `ExtDimensionType{Dr,Cr}N_Key` — with no navigation of their name; none of any other
 * type, a field of such a name being its own data there.
 */
function subcontoKeys(typeName: string | undefined, at: EntitySchema): string[] {
  if (typeName === undefined || !/^AccountingRegister_.+_(?:ExtDimensions|RecordsWithExtDimensions)$/.test(typeName))
    return []
  return Object.keys(at.properties).filter((k) => {
    const m = /^(Type|ExtDimensionType(?:Dr|Cr)?\d*)_Key$/.exec(k)
    return m !== null && !(at.navigation !== undefined && Object.hasOwn(at.navigation, m[1] as string))
  })
}

/** Lower case, `ё` as `е` — how a name is compared for {@link similarNames}. */
function fold(s: string): string {
  return s.toLowerCase().replaceAll('ё', 'е')
}

/** The part of an entity-set name after its kind (`Catalog_Валюты` → `Валюты`); the name where it has none. */
function tail(s: string): string {
  const i = s.indexOf('_')
  return i < 0 ? s : s.slice(i + 1)
}

/** At most this many similar names are shown. */
const MAX_SUGGESTIONS = 5

/**
 * The names of `candidates` close to `given`, closest first, at most five:
 * the same name but for case and `ё`/`е`; with `tails`, the same by the part
 * after the kind prefix (`Валюты`, `Справочник_Валюты` → `Catalog_Валюты`);
 * within an edit distance (Damerau–Levenshtein, adjacent transpositions)
 * of a third of its length — at least 1, at most 3; or holding it whole
 * (four characters and more). Computed only for an error.
 *
 * @internal
 */
export function similarNames(given: string, candidates: Iterable<string>, tails = false): string[] {
  const g = { name: fold(given), tail: fold(tail(given)) }
  const limit = Math.min(3, Math.max(1, Math.floor([...g.name].length / 3)))
  const scored: { name: string; score: number }[] = []
  for (const name of new Set(candidates)) {
    if (name === given) continue
    const score = similarity(g, name, tails, limit)
    if (score !== undefined) scored.push({ name, score })
  }
  scored.sort((a, b) => a.score - b.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return scored.slice(0, MAX_SUGGESTIONS).map((s) => s.name)
}

/** How close `name` is to `given` (folded, with its tail) — lower is closer — or `undefined`: not similar. */
function similarity(
  given: { name: string; tail: string },
  name: string,
  tails: boolean,
  limit: number,
): number | undefined {
  const c = fold(name)
  if (c === given.name) return 0
  const cTail = fold(tail(name))
  if (tails && (cTail === given.name || cTail === given.tail)) return 0.5
  const d = Math.min(distance(given.name, c, limit), tails ? distance(given.tail, cTail, limit) : limit + 1)
  if (d <= limit) return d
  return given.name.length >= 4 && c.includes(given.name) ? limit + 1 : undefined
}

/**
 * The optimal-string-alignment distance of `a` and `b` (insertions,
 * deletions, substitutions, adjacent transpositions), by code point — or
 * `limit + 1` once it is known to exceed `limit`.
 */
function distance(a: string, b: string, limit: number): number {
  const s = [...a]
  const t = [...b]
  if (Math.abs(s.length - t.length) > limit) return limit + 1
  let prev2: number[] = []
  let prev: number[] = Array.from({ length: t.length + 1 }, (_, j) => j)
  for (let i = 1; i <= s.length; i++) {
    const row: number[] = [i]
    let best = i
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1
      let v = Math.min((prev[j] as number) + 1, (row[j - 1] as number) + 1, (prev[j - 1] as number) + cost)
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        v = Math.min(v, (prev2[j - 2] as number) + 1)
      }
      row.push(v)
      if (v < best) best = v
    }
    if (best > limit) return limit + 1
    prev2 = prev
    prev = row
  }
  return Math.min(prev[t.length] as number, limit + 1)
}
