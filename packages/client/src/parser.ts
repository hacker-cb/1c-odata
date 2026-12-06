// packages/client/src/parser.ts

import { type DataShape, DEFAULT_SHAPE } from './connection.js'
import {
  parseReply,
  plainJson,
  RawNumber,
  readCompositeScalar,
  readScalar,
  sameDecimal,
  scrubActive,
  scrubbed,
  underScrub,
} from './edm.js'
import { InvalidArgumentError, ParseError, SchemaGapError } from './errors.js'
import { jsonErrorBody } from './http/error-mapping.js'
import { noScrub, type Scrub } from './http/secrets.js'
import { setOwn } from './own-key.js'
import { presentation, requirePathSchema } from './query/schema-check.js'
import { GUID_RE } from './scalars.js'
import { isCompositeReference, isEnumType, schemaOfType, typeNameOfRef } from './schema-lookup.js'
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
  /**
   * The scrub for the credentials the request carried (`RawResponse.scrub`):
   * an error of this parse quotes nothing of them (#364).
   *
   * @internal
   */
  scrub?: Scrub | undefined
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
  scrub?: Scrub,
): ParseOptions {
  const { typeName } = requirePathSchema(client.metadataIndex, path)
  return {
    serverTimezone: client.serverTimezone,
    typeHint: typeName,
    metadataIndex: client.metadataIndex,
    ...(client.shape !== undefined ? { shape: client.shape } : {}),
    ...(scrub !== undefined ? { scrub } : {}),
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

/**
 * Parse a V3 collection response. Every value is read by the type the schema
 * declares for it — never by what it looks like — by the rules of `edm.ts`
 * `readScalar` (the type contract of STABILITY.md):
 *   - `odata.count` (string in 1С) → `number`
 *   - `Edm.DateTime` → `OneCDateTime` carrying `serverTimezone`, the empty date
 *     `0001-01-01T00:00:00` → `null`
 *   - `Edm.Int64` → `number` (past ±(2^53 − 1) a `ParseError`), `bigint` or the
 *     wire text per `shape.int64Mode`; `Edm.Byte/SByte/Int16/Int32` → `number`
 *     in range; `Edm.Double/Single/Decimal` → `number` equal to the text sent
 *     (else a `ParseError`) or that text per `shape.decimalMode` — the text read
 *     through `JSON.parse`'s source access only where a page needs it
 *     (`parseReplyJson`); `Edm.Guid`, `Edm.Boolean`, `Edm.String` checked as such
 *   - `<Nav>@navigationLinkUrl` annotations (a `minimalmetadata` reply's) are dropped
 *   - a ValueStorage pair → ValueStorage object (or null on a null half), its
 *     halves removed; a half sent without its pair stays as it came
 *   - a tabular part, a complex value, an expanded navigation or a composite
 *     reference's `<P>_Expanded` → read by its own type's schema. Where that
 *     schema is not found, or the value's form does not fit its declared type
 *     (an object in an `Edm.*` field, no array in a collection, a string in an
 *     `Edm.Boolean`), the reply is a `ParseError` naming the field's path and the
 *     type sought — never a value handed over unread.
 *   - a field the schema does not declare stays as it came, unconverted.
 *
 * A body without a `value` array, or with a row that is not an object, is a
 * `ParseError` — 1С sends an empty result as `"value": []`; so is one carrying
 * an `odata.error` envelope at its root, naming the envelope's code and message.
 */
export function parseV3Collection<T>(body: string, opts: ParseOptions): CollectionResult<T> {
  return withScrub(opts.scrub, () => parseCollection<T>(body, opts))
}

function parseCollection<T>(body: string, opts: ParseOptions): CollectionResult<T> {
  const { value: parsed, slow } = safeParse(body, opts.shape)
  if (typeof parsed !== 'object' || parsed === null || parsed instanceof RawNumber) {
    throw new ParseError('Expected object at root')
  }
  const obj = parsed as Record<string, unknown>
  refuseErrorEnvelope(obj, 'Expected a "value" array in the collection response', opts.scrub)
  // Before the rows: a malformed count fails the response without mapping them first.
  const count = inlineCount(obj['odata.count'])
  const ctx = readOf(opts, slow)
  const rows = collectionRows(parsed, obj.value)
  const value = mapAll(ctx, () => rows.map((v, i) => mapEntity(v, opts.typeHint, ctx, `value[${i}]`)))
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
    if (!isJsonObject(row)) {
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
function refuseErrorEnvelope(root: Record<string, unknown>, expected: string, scrub: Scrub = noScrub): void {
  // A `null` one is no envelope — as the error mapping of a non-2xx reads it.
  if (!Object.hasOwn(root, 'odata.error') || root['odata.error'] === null) return
  // The envelope as JSON gave it — a code sent as a number read as one, whichever parse path took the body. Scrubbed
  // before it is cut (#364): a credential the cut splits would no longer be found.
  const envelope = root['odata.error']
  const body = jsonErrorBody(plainJson(envelope))
  // A code sent as a long number is scrubbed as the text it came as — read as a number it may have lost its last
  // digits, and a password of digits with them.
  const sentCode = isJsonObject(envelope) && envelope.code instanceof RawNumber ? envelope.code.source : body.code
  const [code, message] = [scrub(sentCode), scrub(body.message)]
  const coded = code !== '' ? ` (code ${JSON.stringify(clip(code, 20))})` : ''
  // The message is cut: a server's diagnostics can run to megabytes, and an error message is read whole.
  const e = new ParseError(`${expected}, got an odata.error envelope${coded}: ${clip(message, ERROR_MESSAGE_MAX)}`)
  envelopes.add(e)
  throw e
}

/** The `ParseError`s that are an `odata.error` envelope a 2xx carried — 1С's refusal, passed on with a 200. */
const envelopes = new WeakSet<ParseError>()

/**
 * Whether `e` is an `odata.error` envelope a 2xx body carried (#301): 1С
 * refused the request — the reply of a write so is no write made.
 *
 * @internal
 */
export function isErrorEnvelope(e: ParseError): boolean {
  return envelopes.has(e)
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
export function refuseErrorBody(body: string, expected: string, scrub?: Scrub): void {
  withScrub(scrub, () => refuseErrorBodyAs(body, expected, scrub))
}

function refuseErrorBodyAs(body: string, expected: string, scrub: Scrub | undefined): void {
  if (body.trim() === '') return
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    refuseErrorEnvelope(parsed as Record<string, unknown>, expected, scrub)
  }
}

/** A JSON value by its kind, for a message — never its content beyond a short scalar. */
function describeJson(v: unknown): string {
  // A number's text is scrubbed before it is cut, as a string's is: a password of digits is a number's text too.
  if (v instanceof RawNumber) return `number ${clip(scrubbed(v.source), 50)}`
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'an array'
  if (typeof v === 'object') return 'an object'
  // A string is cut before it is quoted — never serialized whole, never split inside a character or an escape.
  if (typeof v === 'string') return `string ${JSON.stringify(clip(scrubbed(v), 50))}`
  return `${typeof v} ${scrubbed(String(v))}`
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
  const shown = keys.slice(0, 5).map((k) => JSON.stringify(clip(scrubbed(k), 40)))
  return `keys ${shown.join(', ')}${keys.length > 5 ? `, … (${keys.length} in all)` : ''}`
}

/**
 * The `odata.count` of a collection (`$inlinecount=allpages`) — a string in 1С,
 * read by the `/$count` rule; a JSON number taken where it is a non-negative
 * safe integer. Absent is `undefined`; anything else is a `ParseError`.
 */
function inlineCount(given: unknown): number | undefined {
  // A number kept with its text is a count only where that text is its decimal value (`5.0`, not `1.0000000000000001`).
  if (given instanceof RawNumber && !sameDecimal(given.source, String(given.value))) {
    throw new ParseError(
      `Expected a non-negative integer row count in odata.count, got: number ${clip(scrubbed(given.source), 50)}`,
    )
  }
  const raw = given instanceof RawNumber ? given.value : given
  if (raw === undefined) return undefined
  if (typeof raw === 'string') return strictCount(raw, 'odata.count')
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw
  // Not `String(raw)`: a JSON object with a `"toString"` key fails it with a TypeError.
  // The value as it was sent — a number by its text, which a read as a number may have changed.
  throw new ParseError(`Expected a non-negative integer row count in odata.count, got: ${describeJson(given)}`)
}

/**
 * Parse a single-entity V3 response (e.g. `Catalog_X(guid'...')` GET).
 * The response object is the entity itself with `odata.metadata` alongside —
 * NOT wrapped in `value`. A body carrying an `odata.error` envelope at its root
 * is a `ParseError` naming its code and message, never an entity (#301).
 */
export function parseV3Single<T>(body: string, opts: ParseOptions): T {
  return withScrub(opts.scrub, () => parseSingle<T>(body, opts))
}

function parseSingle<T>(body: string, opts: ParseOptions): T {
  const { value: parsed, slow } = safeParse(body, opts.shape)
  // An array is no entity: spread into one it would read as `{}` (or `{"0": …}`) with every field missing.
  if (!isJsonObject(parsed)) throw new ParseError('Expected object at root')
  const obj = parsed as Record<string, unknown>
  refuseErrorEnvelope(obj, 'Expected an entity in the response', opts.scrub)
  // Strip odata.metadata from the entity payload
  const { 'odata.metadata': _, ...rest } = obj
  const ctx = readOf(opts, slow)
  return mapAll(ctx, () => mapEntity(rest, opts.typeHint, ctx, '')) as T
}

/**
 * Parse a `/$count` response — the whole (BOM-stripped, trimmed) body a
 * non-negative decimal integer within the safe range. `12oops`, `1.5`, `-1`,
 * `1e3` or an empty body is a `ParseError` rather than a count read off its
 * prefix: a proxy page or a truncated body starting with digits is no total.
 * The one parser of a `/$count` body — `.count()`, register virtual tables.
 */
export function parseV3Count(body: string, scrub?: Scrub): number {
  return withScrub(scrub, () => parseCount(body, scrub))
}

function parseCount(body: string, scrub: Scrub | undefined): number {
  // An `odata.error` envelope passed on with a 200 names its code and message, as a row read's does (#301).
  if (body.trimStart().startsWith('{')) refuseErrorBodyAs(body, 'Expected a row count in /$count', scrub)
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
    throw new ParseError(`Expected a non-negative integer row count in ${source}, got: ${clip(scrubbed(digits), 50)}`)
  }
  return n
}

/** What a read of one reply carries down to every value: the index, the zone and the client's shape resolved. */
interface ReadContext {
  /** Whether the reply was parsed on the slow path — the only one that leaves a `RawNumber` to put back. */
  readonly slow: boolean
  /** The data fields of the reply the schema does not declare, by their path — collected over the whole reply. */
  readonly unknown: string[]
  readonly index: MetadataIndex
  readonly serverTimezone: string
  readonly shape: DataShape
}

function readOf(opts: ParseOptions, slow: boolean): ReadContext {
  return {
    index: opts.metadataIndex,
    serverTimezone: opts.serverTimezone,
    shape: opts.shape ?? DEFAULT_SHAPE,
    slow,
    unknown: [],
  }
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
    throw new SchemaGapError(`${at === '' ? 'The reply' : `Field ${at}`}: no schema for its type ${typeName}`, [at])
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
  if (Object.hasOwn(schema.properties, key)) {
    // A composite-type field: by the type its row names in `<P>_Type` (#389).
    if (isCompositeReference(schema, key)) return mapCompositeValue(v, key, ctx, at, row)
    return mapTyped(v, (schema.properties[key] as PropertySchema).type, ctx, at)
  }
  // A name the schema declares a navigation is one — never a composite's entity.
  if (schema.navigation !== undefined && Object.hasOwn(schema.navigation, key)) {
    return mapNavigation(v, schema.navigation[key] as NavigationSchema, ctx, at)
  }
  if (key.endsWith(EXPANDED) && isCompositeReference(schema, key.slice(0, -EXPANDED.length))) {
    return mapComposite(v, key.slice(0, -EXPANDED.length), ctx, at, row)
  }
  // A presentation field (docs 17.4: `Presentation` of an entity, `<P>____Presentation` of a field or navigation
  // `P` the schema declares — the rule a `$select` is checked by): data `$metadata` leaves out, read as the string
  // it is, or `null`.
  if (key !== `*${PRESENTATION}` && presentation(schema, key)) {
    return v === null ? null : readScalar(v, 'Edm.String', ctx, at)
  }
  // A protocol annotation (`odata.*`, `…@…`) is no data field: as the reply sent it.
  if (key.startsWith('odata.') || key.includes('@')) return ctx.slow ? plainJson(v) : v
  // A data field the schema does not declare — the base gained it: collected for the whole reply, which the
  // client then reads again by a refreshed schema (or fails with SchemaMismatchError). Its value is never handed
  // out: not converted either.
  ctx.unknown.push(at)
  return v
}

/** The suffix 1С names a field's presentation by (docs 17.4: `<P>____Presentation`). */
const PRESENTATION = '____Presentation'

/**
 * `map()` — the reading of a reply's entities — then its fields outside the
 * schema, where it collected any: a {@link SchemaGapError} naming them. A
 * reply that departs from the schema is read again by a refreshed one, so an
 * error the reading meets past such a field is the gap too — the field's
 * neighbour may have changed with it — its own error the `cause`; a gap it
 * meets names the fields collected before it as well.
 */
function mapAll<R>(ctx: ReadContext, map: () => R): R {
  let out: R
  try {
    out = map()
  } catch (e) {
    if (ctx.unknown.length === 0 || !(e instanceof ParseError)) throw e
    const fields = e instanceof SchemaGapError ? [...ctx.unknown, ...e.fields] : ctx.unknown
    throw new SchemaGapError(`${outside(ctx.unknown)}; and ${e.message}`, fields, { cause: e })
  }
  if (ctx.unknown.length > 0) throw new SchemaGapError(outside(ctx.unknown), ctx.unknown)
  return out
}

/** What a message says of fields outside the schema — the first five of them. */
function outside(fields: readonly string[]): string {
  const shown = fields.slice(0, 5).join(', ')
  const more = fields.length > 5 ? `, … (${fields.length} in all)` : ''
  return `The reply carries fields the schema does not declare: ${shown}${more}`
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
  if (!isJsonObject(v)) throw formMismatch(at, type, v)
  return mapEntity(v as Record<string, unknown>, localTypeName(ctx.index, type, at), ctx, at)
}

/**
 * An `Edm.*` (or enumeration) value — `readScalar`'s rules (`edm.ts`), an
 * enumeration's value a member's name: a string.
 */
function mapPrimitive(v: unknown, type: string, ctx: ReadContext, at: string): unknown {
  if (typeof v === 'object' && v !== null && !(v instanceof RawNumber)) throw formMismatch(at, type, v)
  return type.startsWith('Edm.') ? readScalar(v, type, ctx, at) : readScalar(v, 'Edm.String', ctx, at)
}

/** An entity an `$expand` of a navigation brought — one, or a collection where the schema says so. */
function mapNavigation(v: unknown, nav: NavigationSchema, ctx: ReadContext, at: string): unknown {
  if (v === null) return null
  if (nav.collection === true) {
    if (!Array.isArray(v)) throw formMismatch(at, `Collection(${nav.type})`, v)
    // A `null` item is `null`, as in a collection property.
    return v.map((el, i) => {
      if (el === null) return null
      if (!isJsonObject(el)) throw formMismatch(`${at}[${i}]`, nav.type, el)
      return mapEntity(el as Record<string, unknown>, nav.type, ctx, `${at}[${i}]`)
    })
  }
  if (!isJsonObject(v)) throw formMismatch(at, nav.type, v)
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
  if (!isJsonObject(v)) throw formMismatch(at, `the type in ${typeKey}`, v)
  const named = Object.hasOwn(row, typeKey) ? row[typeKey] : undefined
  if (typeof named !== 'string' || named === '' || named.startsWith('Collection(')) {
    throw new ParseError(
      `Field ${at}: the row names no entity type for it in ${typeKey} (got ${named === undefined ? 'none' : describeJson(named)})`,
    )
  }
  return mapEntity(v as Record<string, unknown>, localTypeName(ctx.index, named, at), ctx, at)
}

/**
 * The value of a composite-type field `base` (`Edm.String` in the EDMX, with
 * its dispatch property `<base>_Type`, docs 17.4 "Type") by the type its row
 * names in `<base>_Type` — 1С's explicit statement of the value's type, never
 * a guess from the value (#389):
 *
 * - an `Edm.*` type — by that type's rule, from the string 1С sends or a JSON
 *   value of the type (`edm.ts` `readCompositeScalar`); one it does not read
 *   by is a `ParseError`;
 * - an entity type of the index (`StandardODATA.Catalog_X`) — the reference's
 *   GUID, a string in the 8-4-4-4-12 form (else a `ParseError`);
 * - an enumeration of the index — its member's name, a string;
 * - `<ns>.Undefined` — `null`: 1С says the value is to be ignored;
 * - a type the index does not hold (an object outside the published set) —
 *   read as the EDMX declares the field, `Edm.String`, unconverted: no target
 *   schema is needed for a GUID;
 * - no type named (`<base>_Type` not selected, `null`) — the same.
 *
 * `null` is `null` whatever the type.
 */
function mapCompositeValue(
  v: unknown,
  base: string,
  ctx: ReadContext,
  at: string,
  row: Record<string, unknown>,
): unknown {
  if (v === null) return null
  const typeKey = `${base}_Type`
  const named = Object.hasOwn(row, typeKey) ? row[typeKey] : undefined
  if (typeof named !== 'string') return mapTyped(v, 'Edm.String', ctx, at)
  if (named.startsWith('Edm.')) return readCompositeScalar(v, named, ctx, at, typeKey)
  const prefix = `${ctx.index.schemaNamespace}.`
  if (named === `${prefix}${UNDEFINED}`) return null
  if (isEnumType(ctx.index, named)) return compositeString(v, named, at, typeKey)
  if (typeNameOfRef(ctx.index, named) !== undefined) {
    const guid = compositeString(v, named, at, typeKey)
    if (!GUID_RE.test(guid)) {
      throw new ParseError(
        `Field ${at} (${named}, named in ${typeKey}): expected the reference's GUID, got ${describeJson(v)}`,
      )
    }
    return guid
  }
  return mapTyped(v, 'Edm.String', ctx, at)
}

/** The local name of the type 1С names for a composite value that is `Неопределено` (docs 17.4 "Type"). */
const UNDEFINED = 'Undefined'

/** A composite value of a reference or an enumeration — a string, else a `ParseError` naming the type its row names. */
function compositeString(v: unknown, named: string, at: string, typeKey: string): string {
  if (typeof v !== 'string') {
    throw new ParseError(`Field ${at} (${named}, named in ${typeKey}): expected a string, got ${describeJson(v)}`)
  }
  return v
}

/** The local name of the type `typeRef` names (`<ns>.T`), where the index holds it — else a `ParseError`. */
function localTypeName(index: MetadataIndex, typeRef: string, at: string): string {
  const local = typeNameOfRef(index, typeRef)
  if (local === undefined) throw new SchemaGapError(`Field ${at}: no schema for its type ${typeRef}`, [at])
  return local
}

/** Whether `v` is a JSON object of the reply — not an array, not a number kept with its text. */
function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof RawNumber)
}

/** A value whose JSON form does not fit the type the schema declares for it. */
function formMismatch(at: string, type: string, v: unknown): ParseError {
  return new SchemaGapError(`Field ${at}: expected a value of ${type}, got ${describeJson(v)}`, [at])
}

/** The reply body parsed — `parseReplyJson`'s two paths (`edm.ts`): the numbers' source text where it matters. */
function safeParse(s: string, shape: DataShape | undefined): { value: unknown; slow: boolean } {
  try {
    return parseReply(s, shape)
  } catch (e) {
    // The JSON parser's error quotes the body around the fault — a credential echoed there may stand in it cut, which
    // no scrub finds (#364): it is the cause only of a reply read with no credentials to scrub.
    throw new ParseError('Invalid JSON in response body', scrubActive() ? {} : { cause: e })
  }
}

/**
 * `run()`, a `ParseError` it throws rethrown with `scrub` applied to its
 * message — the credentials the request carried never quoted by an error of
 * its reply's parse, as they are not by an `HTTPError` (#364). A `cause` whose
 * message quotes them (a JSON parser's, citing the body) is dropped; the error's
 * kind and its fields are kept.
 */
function withScrub<R>(scrub: Scrub | undefined, run: () => R): R {
  try {
    return underScrub(scrub, run)
  } catch (e) {
    if (scrub === undefined || !(e instanceof ParseError)) throw e
    throw scrubParseError(e, scrub)
  }
}

/**
 * `e` with `scrub` applied to its message — the same class, its fields kept —
 * or `e` itself where the scrub changes nothing in it.
 *
 * @internal
 */
export function scrubParseError<E extends ParseError>(e: E, scrub: Scrub): E {
  const message = scrub(e.message)
  const cause: unknown = e.cause
  const causeLeaks = leaks(cause, scrub)
  const fields = e instanceof SchemaGapError ? e.fields.map(scrub) : []
  const fieldsLeak = e instanceof SchemaGapError && fields.some((f, i) => f !== e.fields[i])
  if (message === e.message && !causeLeaks && !fieldsLeak) return e
  const opts = cause !== undefined && !causeLeaks ? { cause } : {}
  const out: ParseError =
    e instanceof SchemaGapError
      ? new SchemaGapError(message, fields, { ...opts, soft: e.soft })
      : new ParseError(message, opts)
  if (envelopes.has(e)) envelopes.add(out)
  return out as E
}

/**
 * Whether `cause` quotes what `scrub` takes out — its message, the value an
 * `InvalidArgumentError` carries (`received`: a field's text from the reply),
 * or the cause under it.
 *
 * @internal
 */
export function leaks(cause: unknown, scrub: Scrub, depth = 0): boolean {
  try {
    return leaksAt(cause, scrub, depth)
  } catch {
    return true // A cause that cannot be read (a getter throwing) is not shown to be clean.
  }
}

function leaksAt(cause: unknown, scrub: Scrub, depth: number): boolean {
  if (cause === undefined || cause === null || depth > 4) return false
  if (typeof cause === 'string') return scrub(cause) !== cause
  if (!(cause instanceof Error)) return false
  if (leaks(cause.message, scrub)) return true
  if (cause instanceof InvalidArgumentError && cause.received !== undefined) {
    let text: string
    try {
      text = typeof cause.received === 'string' ? cause.received : (JSON.stringify(cause.received) ?? '')
    } catch {
      return true // A value that does not serialize is not shown to be clean.
    }
    if (leaks(text, scrub)) return true
  }
  return leaksAt(cause.cause, scrub, depth + 1)
}
