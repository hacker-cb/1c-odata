/**
 * Error contract conventions used by `@1c-odata/client`:
 * - All errors extend `ODataError`. Catch broadly with `instanceof ODataError`,
 *   narrow with `instanceof <Subclass>`.
 * - Constructors take `(message: string, options?: XOptions)` where `XOptions`
 *   extends `ODataErrorOptions` (`{ cause?: unknown }`). `cause` is forwarded
 *   to the underlying `Error` via the ES2022 `Error.cause` chain.
 * - Messages are sentence-cased without a trailing period.
 * - Caller-side precondition violations throw `InvalidArgumentError` with
 *   structured `argument` and `received` fields when applicable.
 */

import type { EntityKey } from './url-builder.js'

/**
 * Wire-level OData error body — common shape across JSON `odata.error` and XML
 * `<m:error>` responses. See spec §2.4 (errors) + §2.5.
 * @public
 */
export interface ODataErrorBody {
  /** 1C error code as string ("0".."21" or "-1" for business errors). */
  code: string
  /** Human-readable message, usually Russian. */
  message: string
}

/**
 * Format of the wire-level error body:
 * - `'json'` — `odata.error` envelope (default for 1С OData V3).
 * - `'xml'` — `<m:error>` in the OData metadata namespace: 1С's answer to a
 *   request that asks for XML (`$metadata`, an `Accept` overridden by a hook).
 * - `'none'` — the server returned a non-2xx with no recognizable OData error
 *   envelope (wrong entity-set path, over-long URL, HTML/proxy error page).
 *   `HTTPError.code`/`.odata` are then `undefined`; `.rawBody` holds a
 *   truncated snippet of the raw response.
 * @public
 */
export type ErrorFormat = 'json' | 'xml' | 'none'

/**
 * Minimal descriptor of the HTTP request that produced an error. Attached to
 * errors that originate from a request (`HTTPError`, `NetworkError`,
 * `TimeoutError`). Carries only `method` + `url` — never headers — so logging
 * an error can never leak the `Authorization` header. Absent on errors not tied
 * to a request (`InvalidArgumentError`, `ValidationError`, file-load
 * `MetadataError`).
 * @public
 */
export interface RequestContext {
  method: string
  url: string
}

/**
 * Common options accepted by every `ODataError` subclass.
 * @public
 */
export interface ODataErrorOptions {
  /** Underlying cause (per ES2022 `Error.cause`). */
  cause?: unknown
  /** Request that produced this error, when it originated from an HTTP call. */
  request?: RequestContext
}

/**
 * Base for all library-thrown errors. Always preferred over throwing raw Error
 * so consumers can catch `ODataError` for blanket handling.
 * @public
 */
export abstract class ODataError extends Error {
  override readonly name: string = 'ODataError'
  /** Request that produced this error; `undefined` for non-request errors. */
  readonly request: RequestContext | undefined
  constructor(message: string, options?: ODataErrorOptions) {
    super(message, options)
    this.request = options?.request
  }
}

/**
 * HTTP-level error: server returned non-2xx. Subclasses narrow by category.
 * @public
 */
export interface HTTPErrorOptions extends ODataErrorOptions {
  status: number
  statusText: string
  errorFormat: ErrorFormat
  /** 1С error code — present only when a real OData envelope was parsed. */
  code?: string
  /** Parsed OData error envelope — present only with `errorFormat` `'json'`/`'xml'`. */
  odata?: ODataErrorBody
  /** Truncated raw response text — set when the body was not an OData envelope. */
  rawBody?: string
}

export class HTTPError extends ODataError {
  override readonly name: string = 'HTTPError'
  readonly status: number
  readonly statusText: string
  readonly errorFormat: ErrorFormat
  readonly code: string | undefined
  readonly odata: ODataErrorBody | undefined
  readonly rawBody: string | undefined

  constructor(message: string, opts: HTTPErrorOptions) {
    super(message, opts)
    this.status = opts.status
    this.statusText = opts.statusText
    this.errorFormat = opts.errorFormat
    this.code = opts.code
    this.odata = opts.odata
    this.rawBody = opts.rawBody
  }
}

/**
 * 1C business error (HTTP 500 + odata.error.code "-1"): business handler
 * (`ПередЗаписью`, `ДатыЗапретаИзменения`), Post failed, etc. NEVER retried.
 * @public
 */
export class BusinessError extends HTTPError {
  override readonly name = 'BusinessError'
}

/**
 * Options for {@link ConcurrencyError}. Extends {@link HTTPErrorOptions} with
 * the two `DataVersion`s the client-side guard compared.
 * @public
 */
export interface ConcurrencyErrorOptions extends HTTPErrorOptions {
  /** `DataVersion` the caller asserted via `MutationOptions.expectVersion`. */
  expectedVersion?: string
  /** `DataVersion` the server actually held when the guard ran. */
  actualVersion?: string
}

/**
 * Optimistic-concurrency failure. The 1С server silently ignores `If-Match`
 * regardless of value, so HTTP 412 is never produced server-side. The library
 * throws `ConcurrencyError` from the client-side guard activated by
 * `MutationOptions.expectVersion`: it does a GET and compares `DataVersion`
 * before issuing the mutation.
 *
 * For that client-side guard, `expectedVersion` / `actualVersion` carry the
 * compared values as structured fields — read them directly instead of parsing
 * the message. The synthetic `status: 412` mirrors precondition-failed
 * semantics even though no server response occurred (`errorFormat: 'none'`,
 * no `odata` envelope); both version fields are `undefined` on the rare path
 * where a real HTTP 412 is mapped to this class.
 * @public
 */
export class ConcurrencyError extends HTTPError {
  override readonly name = 'ConcurrencyError'
  readonly expectedVersion: string | undefined
  readonly actualVersion: string | undefined
  constructor(message: string, opts: ConcurrencyErrorOptions) {
    super(message, opts)
    this.expectedVersion = opts.expectedVersion
    this.actualVersion = opts.actualVersion
  }
}

/**
 * Permission/authorization failure (HTTP 401, often with odata.error.code "20").
 * @public
 */
export class PermissionError extends HTTPError {
  override readonly name = 'PermissionError'
}

/**
 * Transport-level error before HTTP semantics applied: ECONNRESET, ENOTFOUND,
 * TLS handshake failure, etc.
 * @public
 */
export class NetworkError extends ODataError {
  override readonly name = 'NetworkError'
}

/**
 * Client-side timeout fired (RequestOptions.timeout exceeded).
 * @public
 */
export interface TimeoutErrorOptions extends ODataErrorOptions {
  timeoutMs: number
}

export class TimeoutError extends ODataError {
  override readonly name = 'TimeoutError'
  readonly timeoutMs: number

  constructor(message: string, opts: TimeoutErrorOptions) {
    super(message, opts)
    this.timeoutMs = opts.timeoutMs
  }
}

/**
 * Options of {@link ParseError}.
 * @public
 */
export interface ParseErrorOptions extends ODataErrorOptions {
  /** The reply is of a write 1С accepted (#370): see {@link ParseError.written}. */
  written?: boolean
  /** The key of the entity written, where it is known: see {@link ParseError.entityKey}. */
  entityKey?: EntityKey | undefined
}

/**
 * HTTP **response** body could not be parsed (invalid JSON / malformed XML in a
 * server reply), or does not fit the type its schema declares. For failures
 * loading or parsing schema metadata — a cached index or an EDMX `$metadata`
 * document — see `MetadataError`.
 *
 * The reply of a write 1С accepted — `create()`, `patch()`, `put()` answered
 * with the entity — that the client fails to read is this error with
 * `written: true`: the write was made, only its reply is lost. Do not repeat
 * it (a repeated `create()` makes a second entity): read the entity again by
 * `entityKey` — after the schema source's `refresh()` where the error is a
 * {@link SchemaMismatchError} (`createClient`'s source; a client given its
 * index alone needs a rebuilt index).
 * @public
 */
export class ParseError extends ODataError {
  // `string`, not the literal: `SchemaMismatchError` extends it under its own name.
  override readonly name: string = 'ParseError'
  /**
   * `true` where the reply is of a write 1С accepted (`create()` / `patch()` /
   * `put()`): the write was made — do not repeat it. `false` for a read, and
   * for an `odata.error` envelope a 2xx carried — 1С refusing the write.
   */
  readonly written: boolean
  /**
   * The key of the entity a write with `written: true` made or changed — the
   * call's own for `patch()` / `put()`; for `create()`, the reply's fields of
   * the key the set's schema declares (`EntitySchema.key`): a catalog's or a
   * document's `Ref_Key` as its GUID string, a register's record set's
   * `{ Recorder, Recorder_Type }`, an independent information register's
   * `Period` and dimensions as an object of them, each field read as a read
   * of the entity reads it — where the reply carries every one of them, each
   * of its type; `undefined` otherwise (never a key in part), and where the
   * key quotes the credentials the request sent.
   */
  readonly entityKey: EntityKey | undefined

  constructor(message: string, opts: ParseErrorOptions = {}) {
    super(message, opts)
    this.written = opts.written === true
    this.entityKey = opts.entityKey
  }
}

/**
 * Failure loading or parsing schema metadata: a cached index (JSON / shape
 * validation via `parseMetadataIndex`) or an EDMX `$metadata` document
 * (`parseEdmx`). Distinct from `ParseError`,
 * which is reserved for HTTP response-body parse failures.
 *
 * Carries a `request` {@link RequestContext} when the metadata was fetched over
 * the network (a `SchemaSource` load) — so a parse failure points at the base it
 * came from; `undefined` for a cached index.
 * @public
 */
export class MetadataError extends ODataError {
  override readonly name = 'MetadataError'
}

/**
 * Caller-side input violation: argument failed a precondition check
 * (negative top, missing required option, malformed URL, etc.).
 *
 * `argument` and `received` are diagnostic — surface in messages when relevant.
 * @public
 */
export interface InvalidArgumentErrorOptions extends ODataErrorOptions {
  argument?: string
  received?: unknown
}

export class InvalidArgumentError extends ODataError {
  // Widened to `string`, as `HTTPError`'s: a subclass (`UnknownSchemaNameError`) names itself.
  override readonly name: string = 'InvalidArgumentError'
  readonly argument: string | undefined
  readonly received: unknown

  constructor(message: string, opts?: InvalidArgumentErrorOptions) {
    super(message, opts)
    this.argument = opts?.argument
    this.received = opts?.received
  }
}

/**
 * Where in a request an {@link UnknownSchemaNameError} found the name: the
 * path it goes to (`entitySet` — an entity set, or a virtual table
 * `<Set>/<Function>(…)`), a system query option, or the filter DSL.
 *
 * @public
 */
export type SchemaNamePlace = 'entitySet' | '$select' | '$orderby' | '$expand' | 'filter'

/**
 * Options of {@link UnknownSchemaNameError}.
 *
 * @public
 */
export interface UnknownSchemaNameErrorOptions extends ODataErrorOptions {
  entitySet: string
  place: SchemaNamePlace
  path: string
  segment: string
  owner: string | undefined
  suggestions: readonly string[]
  schemaLoadedAt: number | undefined
}

/**
 * A name of a request — its entity set or virtual table, or a field or path in
 * its `$select` / `$orderby` / `$expand` / filter — that the client's current
 * schema does not hold. Thrown before the request: nothing goes to 1С, and the
 * schema is not refreshed for it — a name the schema lacks is almost always
 * the caller's (a typo, another base). A field the base gained since the
 * schema was loaded is known after a restart, `SchemaSource.refresh()`, a
 * reply of 1С that carries it, or the schema's `ttl`.
 *
 * `argument` is the `place`, `received` the `path`.
 *
 * @public
 */
export class UnknownSchemaNameError extends InvalidArgumentError {
  override readonly name: string = 'UnknownSchemaNameError'
  /** The path the request goes to — an entity set, or a virtual table `<Set>/<Function>(…)` — as given. */
  readonly entitySet: string
  /** Where in the request the name is. */
  readonly place: SchemaNamePlace
  /** The name as given there — `'Контрагент/Наименованиее'`, a whole `entitySet`. */
  readonly path: string
  /** The segment of `path` the schema does not hold — `'Наименованиее'`. */
  readonly segment: string
  /**
   * The type it was looked for in — `'Catalog_Контрагенты'`, a tabular part's
   * row type; the entity set where a virtual table of it is unknown;
   * `undefined` for an unknown entity set.
   */
  readonly owner: string | undefined
  /** Names of the schema close to `segment`, at most five, closest first. */
  readonly suggestions: readonly string[]
  /** When the schema the name was checked against was loaded (`Schema.loadedAt`, epoch ms); `undefined` where unknown. */
  readonly schemaLoadedAt: number | undefined

  constructor(message: string, opts: UnknownSchemaNameErrorOptions) {
    super(message, { ...opts, argument: opts.place, received: opts.path })
    this.entitySet = opts.entitySet
    this.place = opts.place
    this.path = opts.path
    this.segment = opts.segment
    this.owner = opts.owner
    this.suggestions = Object.freeze([...opts.suggestions])
    this.schemaLoadedAt = opts.schemaLoadedAt
  }
}

/**
 * Options of {@link SchemaMismatchError}.
 *
 * @public
 */
export interface SchemaMismatchErrorOptions extends ParseErrorOptions {
  entitySet: string
  fields: readonly string[]
  fingerprint: string
  offset?: number | undefined
}

/**
 * A reply of 1С that does not fit the schema the client reads by — a data
 * field the schema does not declare (the base gained it since the schema was
 * loaded), or a value whose JSON type does not fit its field's declared type
 * (the base changed it) — that refreshing the schema did not settle. The client
 * refreshed its schema source once for the reply (`SchemaSource.refresh` with
 * `ifOlderThan: refreshWindow`) and read the same reply again by the new
 * schema; the field is still not there, or the refresh failed (`cause` — its
 * error), was skipped inside the window, or the client has no source to
 * refresh (built with its index alone). Protocol keys are never data fields:
 * `odata.*`, `…@…`, a composite reference's `<P>_Expanded`, the presentation
 * fields `Presentation` / `<P>____Presentation`.
 *
 * Its message, as every error quoting a reply, has the request's credentials
 * scrubbed.
 *
 * @public
 */
export class SchemaMismatchError extends ParseError {
  override readonly name: string = 'SchemaMismatchError'
  /** The path the reply came from — an entity set, or a virtual table `<Set>/<Function>(…)`. */
  readonly entitySet: string
  /**
   * The fields of the reply that do not fit, by their path in it
   * (`value[3].Товары[0].НовоеПоле`).
   */
  readonly fields: readonly string[]
  /** The fingerprint (`SchemaFingerprint.index`) of the schema the reply was last read against. */
  readonly fingerprint: string
  /**
   * In `stream()` / `pages()`: the `$skip` of the page whose reply did not fit
   * — the pages before it were handed out; `undefined` elsewhere.
   */
  readonly offset: number | undefined

  constructor(message: string, opts: SchemaMismatchErrorOptions) {
    super(message, opts)
    this.entitySet = opts.entitySet
    this.fields = Object.freeze([...opts.fields])
    this.fingerprint = opts.fingerprint
    this.offset = opts.offset
  }
}

/**
 * A reply that departs from the schema it is read by — fields outside it, a
 * value of another JSON type than its field's — as the parser finds it: the
 * client turns it into an attempt to refresh the schema and, failing that, a
 * {@link SchemaMismatchError}. A `ParseError` to any other caller.
 *
 * @internal
 */
export class SchemaGapError extends ParseError {
  /** The fields that do not fit, by their path in the reply. */
  readonly fields: readonly string[]
  /**
   * A value of the right JSON type in a form its declared type does not take
   * (a GUID field's string that is no GUID): a type change, or a corrupt value.
   * A refresh is tried; where it does not settle the reply, the value is corrupt
   * — a plain `ParseError`, not a `SchemaMismatchError`.
   */
  readonly soft: boolean

  constructor(message: string, fields: readonly string[], opts: ODataErrorOptions & { soft?: boolean } = {}) {
    const { soft, ...rest } = opts
    super(message, rest)
    this.fields = Object.freeze([...fields])
    this.soft = soft === true
  }
}

/**
 * Why a checked read is not consistent ({@link ConsistencyError.reason}):
 * `'shift'` — a page after the first did not open with the last row read (a
 * row removed, written or moved across the cursor); `'count'` — the set's
 * `$count` after the read is not the one before; `'rows'` — the distinct rows
 * read are not what the window held (more, as soon as they are; fewer, at the
 * end).
 *
 * @public
 */
export type ConsistencyReason = 'shift' | 'count' | 'rows'

/**
 * Options of {@link ConsistencyError}.
 *
 * @public
 */
export interface ConsistencyErrorOptions extends ODataErrorOptions {
  entitySet: string
  reason: ConsistencyReason
  counted: number
  countedAfter?: number | undefined
  distinct: number
  duplicates: number
  expected: number
}

/**
 * A read by pages with `consistency: 'checked'` (`stream()` / `pages()`) that
 * did not come out whole — the set changed while it was read, and by offset,
 * as 1С alone allows, that skips or repeats rows. `reason` says how it showed:
 * a page after the first that did not open with the last row read (`'shift'`
 * — a row removed, written or moved across the cursor), the set's `$count`
 * after the read not the one before (`'count'`), or the distinct rows read not
 * the number the window held (`'rows'`; `expected`: `min(top, counted − skip)`).
 * The rows handed out before the error stand as they were read; what to do —
 * read again, or refuse — is the caller's.
 *
 * Thrown as soon as a page shows it (`'shift'`, more rows than `expected`;
 * `countedAfter` then `undefined`), or after the last page.
 *
 * @public
 */
export class ConsistencyError extends ODataError {
  override readonly name: string = 'ConsistencyError'
  /** The path the rows came from — an entity set, as given to `query()`. */
  readonly entitySet: string
  /** Why the read is not consistent — see {@link ConsistencyReason}. */
  readonly reason: ConsistencyReason
  /** The set's `$count` (its `$filter`, no `$select` / `$expand`) before the first page. */
  readonly counted: number
  /** The same `$count` after the last page; `undefined` where the read stopped early. */
  readonly countedAfter: number | undefined
  /**
   * The distinct rows read — duplicates dropped. On an early stop the rows of
   * the page that went past the window are among them, though not handed out.
   */
  readonly distinct: number
  /** The rows dropped as already handed out — their key came before on the same page. */
  readonly duplicates: number
  /** The rows the window held by `counted`: `min(top, counted − skip)`, `top` the query's `.top()` where set. */
  readonly expected: number

  constructor(message: string, opts: ConsistencyErrorOptions) {
    super(message, opts)
    this.entitySet = opts.entitySet
    this.reason = opts.reason
    this.counted = opts.counted
    this.countedAfter = opts.countedAfter
    this.distinct = opts.distinct
    this.duplicates = opts.duplicates
    this.expected = opts.expected
  }
}
