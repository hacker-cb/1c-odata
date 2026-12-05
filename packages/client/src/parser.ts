// packages/client/src/parser.ts

import { type DataShape, DEFAULT_SHAPE } from './connection.js'
import { InvalidArgumentError, ParseError } from './errors.js'
import { jsonErrorBody } from './http/error-mapping.js'
import { setOwn } from './own-key.js'
import { requirePathSchema } from './query/schema-check.js'
import { isCompositeReference, isEnumType, schemaOfType, typeNameOfRef } from './schema-lookup.js'
import { parseInZone } from './timezone.js'
import { ONEC_EMPTY_DATE } from './types/core.js'
import type { EntitySchema, MetadataIndex, NavigationSchema, PropertySchema } from './validate.js'

export interface ParseOptions {
  serverTimezone: string
  /** EntityType local name of the rows (e.g. `Catalog_X`) — the schema every value is read by. */
  typeHint: string
  /** Schema index — built from `$metadata` or revived from a cache. */
  metadataIndex: MetadataIndex
  /**
   * The client's data shape (`ODataV3ClientOptions.shape`); absent — `DEFAULT_SHAPE`.
   *
   * @internal
   */
  shape?: DataShape | undefined
}

/**
 * Build `ParseOptions` for a parser call from a V3 client + read-path context.
 * `path` is an entity set, or a virtual table of one (`<Set>/<Function>(…)`):
 * its rows are typed by the function's row type (`MetadataIndex.functions`,
 * #300) — the set's own type for `SliceLast` / `SliceFirst`, `<type>_Balance`
 * and the like for the others. A path the index holds no type for is the
 * `InvalidArgumentError` of {@link requirePathSchema} — the check every read
 * already made before its request.
 *
 * `client` is typed structurally (not as `ODataV3Client<unknown>`) so the
 * helper is callable with plain object literals from unit tests, AND so
 * `parser.ts` does not need to import the v3 client (which would create a
 * `parser.ts ↔ client/v3-*` cycle).
 *
 * @internal
 */
export function parseOptsFor(
  client: { serverTimezone: string; metadataIndex: MetadataIndex; shape?: DataShape | undefined },
  path: string,
): ParseOptions {
  const { typeName } = requirePathSchema(client.metadataIndex, path)
  return {
    serverTimezone: client.serverTimezone,
    typeHint: typeName,
    metadataIndex: client.metadataIndex,
    ...(client.shape !== undefined ? { shape: client.shape } : {}),
  }
}

export interface CollectionResult<T> {
  odataMetadata: string
  value: T[]
  count?: number
}

/** The suffix of the annotation `minimalmetadata` adds per navigation property of a row. */
const NAVIGATION_LINK = '@navigationLinkUrl'

/** The wire form of an `Edm.Int64` 1С sends — a decimal integer string, optionally negative. */
const INT64_WIRE = /^-?\d+$/

/**
 * Parse a V3 collection response. Every value is read by the type the schema
 * declares for it — never by what it looks like. Maps (in `dateMode='date'`,
 * the default):
 *   - `odata.count` (string in 1С) → `number`
 *   - `Edm.DateTime` strings → `Date` via `parseInZone(v, opts.serverTimezone)`,
 *     except sentinel `0001-01-01T00:00:00` → `null` (sentinel check runs first)
 *   - `<Nav>@navigationLinkUrl` annotations (a `minimalmetadata` reply's) are dropped
 *   - Edm.Int64 → bigint/number per `shape.int64Mode` (a value that is neither
 *     null, a decimal integer string within the 64-bit range nor a safe-integer
 *     JSON number is a `ParseError` in both, untouched in `'string'`); a
 *     ValueStorage pair → ValueStorage object (or null on a null half), its
 *     halves removed; a half sent without its pair stays as it came
 *   - a tabular part, a complex value, an expanded navigation or a composite
 *     reference's `<P>_Expanded` → read by its own type's schema. Where that
 *     schema is not found, or the value's form does not fit its declared type
 *     (an object in an `Edm.*` field, no array in a collection), the reply is
 *     a `ParseError` naming the field's path and the type sought — never a
 *     value handed over unread.
 *   - a field the schema does not declare stays as it came, unconverted.
 *
 * In `dateMode='string'` mode parser passes Edm.DateTime through as wire string —
 * no sentinel handling, no tz conversion. User responsibility via parseInZone helper.
 *
 * A body without a `value` array, or with a row that is not an object, is a
 * `ParseError` — 1С sends an empty result as `"value": []`; so is one carrying
 * an `odata.error` envelope at its root, naming the envelope's code and message.
 */
export function parseV3Collection<T>(body: string, opts: ParseOptions): CollectionResult<T> {
  const parsed = safeParse(body)
  if (typeof parsed !== 'object' || parsed === null) throw new ParseError('Expected object at root')
  const obj = parsed as Record<string, unknown>
  refuseErrorEnvelope(obj, 'Expected a "value" array in the collection response')
  // Before the rows: a malformed count fails the response without mapping them first.
  const count = inlineCount(obj['odata.count'])
  const ctx = readOf(opts)
  const value = collectionRows(parsed, obj.value).map((v, i) => mapEntity(v, opts.typeHint, ctx, `value[${i}]`))
  const result: CollectionResult<T> = {
    odataMetadata: typeof obj['odata.metadata'] === 'string' ? (obj['odata.metadata'] as string) : '',
    value: value as T[],
  }
  if (count !== undefined) result.count = count
  return result
}

/**
 * The rows of a collection response — its `value` array, every row an object.
 * 1С answers every collection read with one, an empty result as `"value": []`
 * (checked live on entity sets and on every register virtual table), so a body
 * without it — a gateway's `{"error": …}` with a 200, a truncated or foreign
 * body — is a `ParseError` naming what came instead, never "no rows".
 */
function collectionRows(root: unknown, value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    const got =
      value !== undefined
        ? `"value" ${describeJson(value)}`
        : Array.isArray(root)
          ? 'an array at root'
          : `no "value" — ${rootKeys(root as Record<string, unknown>)}`
    throw new ParseError(`Expected a "value" array in the collection response, got ${got}`)
  }
  value.forEach((row, i) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new ParseError(`Expected an object at value[${i}] of the collection response, got ${describeJson(row)}`)
    }
  })
  return value as Record<string, unknown>[]
}

/**
 * Throw a `ParseError` where a 2xx body carries an `odata.error` envelope at
 * its root — what 1С answers a failed request with, there with a 4xx / 5xx —
 * naming the envelope's code and message: a proxy or a balancer passing it on
 * with a 200 must not have it read as an entity or as rows (#301). No entity
 * of 1С has a field of that name.
 */
function refuseErrorEnvelope(root: Record<string, unknown>, expected: string): void {
  // A `null` one is no envelope — as the error mapping of a non-2xx reads it.
  if (!Object.hasOwn(root, 'odata.error') || root['odata.error'] === null) return
  const { code, message } = jsonErrorBody(root['odata.error'])
  const coded = code !== '' ? ` (code ${JSON.stringify(clip(code, 20))})` : ''
  // The message is cut: a server's diagnostics can run to megabytes, and an error message is read whole.
  throw new ParseError(`${expected}, got an odata.error envelope${coded}: ${clip(message, ERROR_MESSAGE_MAX)}`)
}

/** How much of an envelope's message a `ParseError` carries, in characters (code points). */
const ERROR_MESSAGE_MAX = 1000

/**
 * Refuse the 2xx body of a write whose reply is not read — `Post()` /
 * `Unpost()`, a write function, `delete()`, `writeStream()` — where it carries
 * an `odata.error` envelope at its root: a `ParseError` as {@link parseV3Single}
 * throws, never a success (#301). An empty body, or one that is no JSON
 * object, passes as before: 1С answers these with no body to read.
 *
 * @internal
 */
export function refuseErrorBody(body: string, expected: string): void {
  if (body.trim() === '') return
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    refuseErrorEnvelope(parsed as Record<string, unknown>, expected)
  }
}

/** A JSON value by its kind, for a message — never its content beyond a short scalar. */
function describeJson(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'an array'
  if (typeof v === 'object') return 'an object'
  // A string is cut before it is quoted — never serialized whole, never split inside a character or an escape.
  if (typeof v === 'string') return `string ${JSON.stringify(clip(v, 50))}`
  return `${typeof v} ${String(v)}`
}

/** `s` cut to its first `max` characters (code points), `…` marking a cut. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s
  let out = ''
  let n = 0
  for (const ch of s) {
    if (n === max) return `${out}…`
    out += ch
    n++
  }
  return out
}

/** The first keys of a response body's root object, for a message. */
function rootKeys(root: Record<string, unknown>): string {
  const keys = Object.keys(root)
  if (keys.length === 0) return 'an empty object'
  const shown = keys.slice(0, 5).map((k) => JSON.stringify(clip(k, 40)))
  return `keys ${shown.join(', ')}${keys.length > 5 ? `, … (${keys.length} in all)` : ''}`
}

/**
 * The `odata.count` of a collection (`$inlinecount=allpages`) — a string in 1С,
 * read by the `/$count` rule; a JSON number taken where it is a non-negative
 * safe integer. Absent is `undefined`; anything else is a `ParseError`.
 */
function inlineCount(raw: unknown): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'string') return strictCount(raw, 'odata.count')
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw
  // Not `String(raw)`: a JSON object with a `"toString"` key fails it with a TypeError.
  throw new ParseError(`Expected a non-negative integer row count in odata.count, got: ${describeJson(raw)}`)
}

/**
 * Parse a single-entity V3 response (e.g. `Catalog_X(guid'...')` GET).
 * The response object is the entity itself with `odata.metadata` alongside —
 * NOT wrapped in `value`. A body carrying an `odata.error` envelope at its root
 * is a `ParseError` naming its code and message, never an entity (#301).
 */
export function parseV3Single<T>(body: string, opts: ParseOptions): T {
  const parsed = safeParse(body)
  // An array is no entity: spread into one it would read as `{}` (or `{"0": …}`) with every field missing.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ParseError('Expected object at root')
  }
  const obj = parsed as Record<string, unknown>
  refuseErrorEnvelope(obj, 'Expected an entity in the response')
  // Strip odata.metadata from the entity payload
  const { 'odata.metadata': _, ...rest } = obj
  return mapEntity(rest, opts.typeHint, readOf(opts), '') as T
}

/**
 * Parse a `/$count` response — the whole (BOM-stripped, trimmed) body a
 * non-negative decimal integer within the safe range. `12oops`, `1.5`, `-1`,
 * `1e3` or an empty body is a `ParseError` rather than a count read off its
 * prefix: a proxy page or a truncated body starting with digits is no total.
 * The one parser of a `/$count` body — `.count()`, register virtual tables.
 */
export function parseV3Count(body: string): number {
  // An `odata.error` envelope passed on with a 200 names its code and message, as a row read's does (#301).
  if (body.trimStart().startsWith('{')) refuseErrorBody(body, 'Expected a row count in /$count')
  return strictCount(body, '/$count')
}

/**
 * `text` as a row count — trimmed (`trim` takes a BOM too), then only `^\d+$`
 * within the safe range — or a `ParseError` naming `source`.
 */
function strictCount(text: string, source: string): number {
  const digits = text.trim()
  const n = /^\d+$/.test(digits) ? Number(digits) : Number.NaN
  if (!Number.isSafeInteger(n)) {
    throw new ParseError(`Expected a non-negative integer row count in ${source}, got: ${digits.slice(0, 50)}`)
  }
  return n
}

/** What a read of one reply carries down to every value: the index, the zone and the client's shape resolved. */
interface ReadContext {
  readonly index: MetadataIndex
  readonly serverTimezone: string
  readonly shape: DataShape
}

function readOf(opts: ParseOptions): ReadContext {
  return { index: opts.metadataIndex, serverTimezone: opts.serverTimezone, shape: opts.shape ?? DEFAULT_SHAPE }
}

/** The path of `key` below `at` — `''` for the reply's root entity. */
function fieldPath(at: string, key: string): string {
  return at === '' ? key : `${at}.${key}`
}

/**
 * An entity of the type `typeName` names, each field read by the type its
 * schema declares. A type the index does not hold is a `ParseError` naming
 * `at` and the type — never a value read without its schema.
 */
function mapEntity(
  obj: Record<string, unknown>,
  typeName: string,
  ctx: ReadContext,
  at: string,
): Record<string, unknown> {
  const schema = schemaOfType(ctx.index, typeName)
  if (schema === undefined) {
    throw new ParseError(`${at === '' ? 'The reply' : `Field ${at}`}: no schema for its type ${typeName}`)
  }

  // Every key the body sent becomes the row's own field — `__proto__` included (`JSON.parse` makes it an own
  // key; plain assignment would swap the row's prototype for it).
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    // A `<Nav>@navigationLinkUrl` is an annotation of the `minimalmetadata` reply a read of a ValueStorage asks
    // for (#289), never data: dropped, so a row reads the same in either format.
    if (k.endsWith(NAVIGATION_LINK)) continue
    setOwn(out, k, mapField(v, k, schema, ctx, fieldPath(at, k), obj))
  }

  // Group ValueStorage triples: <X>_Base64Data + <X>_Type → ValueStorage, a null `_Base64Data` → out[base] = null;
  // the flat halves go once grouped. Only a pair is grouped: a half the body sent alone (`$select` named one) — or
  // a pair neither form fits, bytes beside a null `_Type` among them — stays the fields it came as: read as
  // `null`, such bytes would be cleared by writing the row back (#293).
  for (const base of schema.valueStorages ?? []) {
    const b64Key = `${base}_Base64Data`
    const ctKey = `${base}_Type`
    if (!Object.hasOwn(out, b64Key) || !Object.hasOwn(out, ctKey)) continue
    const b64 = out[b64Key]
    const ct = out[ctKey]
    if (typeof b64 === 'string' && typeof ct === 'string') {
      setOwn(out, base, { contentType: ct, base64Data: b64 })
    } else if (b64 === null && (ct === null || typeof ct === 'string')) {
      setOwn(out, base, null)
    } else {
      continue
    }
    delete out[b64Key]
    delete out[ctKey]
  }

  return out
}

/**
 * One field of an entity of `schema`: a declared property by its type, a
 * navigation an `$expand` brought by its target, a composite reference's
 * `<P>_Expanded` by the type its row names in `<P>_Type` (#302). A field the
 * schema does not declare stays as it came — no type is guessed for it.
 */
function mapField(
  v: unknown,
  key: string,
  schema: EntitySchema,
  ctx: ReadContext,
  at: string,
  row: Record<string, unknown>,
): unknown {
  if (Object.hasOwn(schema.properties, key))
    return mapTyped(v, (schema.properties[key] as PropertySchema).type, ctx, at)
  // A name the schema declares a navigation is one — never a composite's entity.
  if (schema.navigation !== undefined && Object.hasOwn(schema.navigation, key)) {
    return mapNavigation(v, schema.navigation[key] as NavigationSchema, ctx, at)
  }
  if (key.endsWith(EXPANDED) && isCompositeReference(schema, key.slice(0, -EXPANDED.length))) {
    return mapComposite(v, key.slice(0, -EXPANDED.length), ctx, at, row)
  }
  return v
}

/**
 * A value of the declared type `type` — `Edm.*`, `Collection(…)` of either
 * kind, or a complex type of the index. `null` is `null` whatever the type.
 */
function mapTyped(v: unknown, type: string, ctx: ReadContext, at: string): unknown {
  if (v === null) return null
  const item = /^Collection\((.*)\)$/.exec(type)?.[1]
  if (item !== undefined) {
    if (!Array.isArray(v)) throw formMismatch(at, type, v)
    return v.map((el, i) => (el === null ? null : mapTyped(el, item, ctx, `${at}[${i}]`)))
  }
  if (type.startsWith('Edm.')) return mapPrimitive(v, type, ctx, at)
  // An enumeration's value is a scalar, its member's name: as it came.
  if (isEnumType(ctx.index, type)) return mapPrimitive(v, type, ctx, at)
  if (typeof v !== 'object' || Array.isArray(v)) throw formMismatch(at, type, v)
  return mapEntity(v as Record<string, unknown>, localTypeName(ctx.index, type, at), ctx, at)
}

/**
 * An `Edm.*` (or enumeration) value: a JSON scalar, converted where its type asks for it. An object or array is a
 * `ParseError` in every shape — `dateMode: 'string'` passes a date-time's scalar through untouched, not a
 * value of another form.
 */
function mapPrimitive(v: unknown, type: string, ctx: ReadContext, at: string): unknown {
  if (typeof v === 'object' && v !== null) throw formMismatch(at, type, v)
  if (type === 'Edm.Int64') {
    const mode = ctx.shape.int64Mode ?? DEFAULT_SHAPE.int64Mode
    return mode === 'string' ? v : int64Value(v, at, mode)
  }
  if (type === 'Edm.DateTime') {
    // `dateMode: 'string'` passes the scalar through untouched.
    if (ctx.shape.dateMode === 'string') return v
    if (typeof v !== 'string') {
      throw new ParseError(`Edm.DateTime field ${at}: expected a date-time string or null, got ${describeJson(v)}`)
    }
    if (v === ONEC_EMPTY_DATE) return null
    return parseDateTime(v, at, ctx.serverTimezone)
  }
  return v
}

/** An entity an `$expand` of a navigation brought — one, or a collection where the schema says so. */
function mapNavigation(v: unknown, nav: NavigationSchema, ctx: ReadContext, at: string): unknown {
  if (v === null) return null
  if (nav.collection === true) {
    if (!Array.isArray(v)) throw formMismatch(at, `Collection(${nav.type})`, v)
    // A `null` item is `null`, as in a collection property.
    return v.map((el, i) => {
      if (el === null) return null
      if (typeof el !== 'object' || Array.isArray(el)) throw formMismatch(`${at}[${i}]`, nav.type, el)
      return mapEntity(el as Record<string, unknown>, nav.type, ctx, `${at}[${i}]`)
    })
  }
  if (typeof v !== 'object' || Array.isArray(v)) throw formMismatch(at, nav.type, v)
  return mapEntity(v as Record<string, unknown>, nav.type, ctx, at)
}

/** The key 1С sends the entity an `$expand` through a reference of composite type brought under (17.4.6.4). */
const EXPANDED = '_Expanded'

/**
 * The entity under `<base>_Expanded`, `base` a composite reference: read by
 * the type the row names in `<base>_Type` (`StandardODATA.Catalog_Организации`)
 * — only the row says it: 1С expands the reference whatever type its value
 * has, the type segment of the `$expand` steering only what is expanded inside
 * (checked live). A row naming no type there (none, an empty one, a
 * collection's), or one the index does not hold (`StandardODATA.Undefined`
 * among them), is a `ParseError`.
 */
function mapComposite(v: unknown, base: string, ctx: ReadContext, at: string, row: Record<string, unknown>): unknown {
  if (v === null) return null
  const typeKey = `${base}_Type`
  if (typeof v !== 'object' || Array.isArray(v)) throw formMismatch(at, `the type in ${typeKey}`, v)
  const named = Object.hasOwn(row, typeKey) ? row[typeKey] : undefined
  if (typeof named !== 'string' || named === '' || named.startsWith('Collection(')) {
    throw new ParseError(
      `Field ${at}: the row names no entity type for it in ${typeKey} (got ${named === undefined ? 'none' : describeJson(named)})`,
    )
  }
  return mapEntity(v as Record<string, unknown>, localTypeName(ctx.index, named, at), ctx, at)
}

/** The local name of the type `typeRef` names (`<ns>.T`), where the index holds it — else a `ParseError`. */
function localTypeName(index: MetadataIndex, typeRef: string, at: string): string {
  const local = typeNameOfRef(index, typeRef)
  if (local === undefined) throw new ParseError(`Field ${at}: no schema for its type ${typeRef}`)
  return local
}

/** A value whose JSON form does not fit the type the schema declares for it. */
function formMismatch(at: string, type: string, v: unknown): ParseError {
  return new ParseError(`Field ${at}: expected a value of ${type}, got ${describeJson(v)}`)
}

/**
 * An `Edm.Int64` wire value converted per `int64Mode` — `null`, a decimal
 * integer string within the signed 64-bit range (what 1С sends), or a JSON
 * number that is a safe integer. Anything else is a `ParseError` naming the
 * field and the value, where `BigInt` threw a bare `SyntaxError` on `12x` and
 * read `''` / ` 0x1f ` as 0n / 31n, `Number` made `12x` NaN and `''` 0, and a
 * JSON number reached a `bigint`-typed field as-is, a fraction included.
 */
function int64Value(v: unknown, fieldName: string, mode: 'bigint' | 'number'): unknown {
  // A JSON number is no Edm.Int64 by the OData V3 spec, but a server or proxy sending a whole one costs no
  // value as long as it is a safe integer — refusing it would fail every read of the set for nothing.
  const n =
    typeof v === 'string' ? int64OfWire(v) : typeof v === 'number' && Number.isSafeInteger(v) ? BigInt(v) : undefined
  if (n === undefined) {
    throw new ParseError(
      `Edm.Int64 field ${fieldName}: expected a 64-bit integer string, a safe integer or null, got ${describeJson(v)}`,
    )
  }
  if (mode === 'bigint') return n
  const num = Number(n)
  return num === 0 ? 0 : num // `-0` reads as 0, as it reads as 0n
}

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/**
 * `v` as a `bigint` where it is a decimal integer string within the signed
 * 64-bit range, else `undefined`. Past 19 significant digits it is out of range
 * without `BigInt` ever reading it — a long string costs no arbitrary-precision
 * parse.
 */
function int64OfWire(v: string): bigint | undefined {
  if (!INT64_WIRE.test(v)) return undefined
  const significant = v.length - (v.match(/^-?0*/)?.[0].length ?? 0)
  if (significant > 19) return undefined
  const n = BigInt(v)
  return n >= INT64_MIN && n <= INT64_MAX ? n : undefined
}

/**
 * A wire date-time → `Date` in the server's zone. A time a daylight-saving
 * switch skips or passes twice still parses (`parseInZone`'s `'compatible'`
 * rule): 1С stores wall-clock time without checking it. What does not name a
 * real date-time (`2026-02-30T00:00:00`) is a `ParseError` naming the field
 * and the value — the reply breaks its own schema.
 */
function parseDateTime(v: string, fieldName: string, serverTimezone: string): Date {
  try {
    return parseInZone(v, serverTimezone)
  } catch (err) {
    if (!(err instanceof InvalidArgumentError) || err.argument !== 'naive') throw err
    throw new ParseError(`Edm.DateTime field ${fieldName}: ${err.message}`, { cause: err })
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s)
  } catch (e) {
    throw new ParseError('Invalid JSON in response body', { cause: e })
  }
}
