// packages/client/src/client/v3-client.ts

import { assertAuthHeader } from '../auth/basic.js'
import { assertServerTimezone, assertServiceRoot, assertShape, type DataShape } from '../connection.js'
import { InvalidArgumentError } from '../errors.js'
import type { ODataV3FunctionsBase, WithInstanceRef } from '../functions.js'
import { requestWithRetry } from '../http/retry.js'
import { request, requestStream } from '../http/transport.js'
import { RegisterHelper } from '../register.js'
import { schemaOfSet } from '../schema-lookup.js'
import { type EntityKey, NOMETADATA_JSON, normalizeBaseUrl } from '../url-builder.js'
import { type EntitySchema, type MetadataIndex, ValidationError, validateEntity } from '../validate.js'
import {
  SerializedBody,
  serializeWriteBody,
  splitValueStorages,
  transformDatesToWire,
  transformDateValuesUntyped,
} from '../write-transform.js'
import {
  assertFetch,
  assertRetryPolicy,
  assertSignal,
  assertTimeout,
  type ClientOptions,
  type RequestOptions,
} from './options.js'
import { createFunctionsProxy } from './v3-functions-proxy.js'
import { V3DocumentHandle, V3EntityHandle, V3EntitySetHandle } from './v3-handles.js'
import { V3QueryBuilder } from './v3-query.js'

/**
 * V3-specific client options. Extends core's `ClientOptions` with optional
 * schema-driven behaviors powered by a runtime `MetadataIndex`.
 *
 * @public
 */
export interface ODataV3ClientOptions extends ClientOptions {
  /**
   * Runtime schema index. Any source conforming to the `MetadataIndex`
   * contract works: an index a `SchemaSource` built from a live `$metadata`
   * (`createClient` passes it), one built from EDMX text
   * (`buildMetadataIndex`), or a revived entry (`parseMetadataIndex`). Required when
   * `validateOnWrite` is `true`.
   */
  metadataIndex?: MetadataIndex
  /**
   * Opt-in: when `true`, every `.create()` / `.patch()` / `.put()` runs
   * `validateEntity` against the corresponding schema BEFORE issuing the
   * HTTP request. For `.create()` and `.patch()` a field the body leaves out
   * is no issue — 1С fills it, or keeps it (`Nullable="false"` in its EDMX is
   * no write requirement); `.put()` carries the whole entity, as 1С requires of
   * a PUT (17.4), so a missing non-nullable field is an issue there. A `null`
   * in a non-nullable `Edm.DateTime` goes as the empty date unless
   * `dateMode: 'string'`; a `null` in another non-nullable field, or a string
   * past `maxLength`, is an issue. Defaults to `false`.
   */
  validateOnWrite?: boolean
  /**
   * Override `metadataIndex?.shape` at runtime. Useful when running without
   * any schema (no `metadataIndex`) but still wanting a non-default
   * `dateMode` or `int64Mode` applied. Precedence: `shape` wins over
   * `metadataIndex.shape`.
   *
   * @example
   * ```ts
   * // schema-less client that leaves DateTime wire strings untouched:
   * const client = new ODataV3Client({
   *   baseUrl, auth, serverTimezone: 'Europe/Moscow',
   *   shape: { dateMode: 'string' },
   * })
   * ```
   *
   * @public
   */
  shape?: DataShape
}

const V3_BASE_HEADERS = {
  Accept: NOMETADATA_JSON,
  DataServiceVersion: '3.0',
  MaxDataServiceVersion: '3.0',
}

/**
 * Concrete V3 OData client.
 *
 * Generic over `TFunctions` — a `Functions` interface that
 * shapes `client.functions.<EntitySet>.<Func>(args)` access. Defaults to
 * `ODataV3FunctionsBase`, an open-ended index signature; with a hand-written
 * `Functions` interface the call sites become fully typed.
 *
 * Works without codegen: construct with just `baseUrl` / `auth` /
 * `serverTimezone` and query entity sets by name with
 * `query<UntypedEntity>(...)`. Add a `metadataIndex` (file, runtime fetch, or
 * cache — see `ODataV3ClientOptions.metadataIndex`) to enable schema-driven
 * Int64 / ValueStorage handling and write validation.
 *
 * @example
 * ```ts
 * // schema-less (no codegen, no metadata):
 * const client = new ODataV3Client({
 *   baseUrl: 'http://1c.example.com/base/odata/standard.odata',
 *   auth: BasicAuth({ username: 'user', password: 'pass' }),
 *   serverTimezone: 'Europe/Moscow',
 * })
 * const { value } = await client.query<UntypedEntity>('Catalog_Валюты').top(5).get()
 * ```
 *
 * @public
 */
export class ODataV3Client<TFunctions = ODataV3FunctionsBase> {
  /**
   * Two-level Proxy: `client.functions.<EntitySet>.<Func>(args)`.
   *
   * Heuristic: if `args.ref` is present → POST `<set>(<ref>)/<func>()` (write FI,
   * returns void). Otherwise → GET `<set>/<func>()` (read FI, returns
   * `parsed.value` array or the parsed body). This matches the 12 canonical FIs:
   * Post / Unpost / Start / ExecuteTask are instance-bound writes (need `ref`),
   * Balance / Turnovers / SliceLast / etc. are set-bound reads (no `ref`).
   */
  readonly functions: WithInstanceRef<TFunctions>

  /** Stored v3-specific options (superset of `ClientOptions`) — without `auth`, which only {@link #authHeader} holds. */
  private readonly v3Opts: Omit<ODataV3ClientOptions, 'auth'>

  /** `opts.shape` as the constructor checked it — read once; `undefined` for none (`null` included). */
  private readonly checkedShape: DataShape | undefined

  /**
   * The options kept, checked and normalized — without `auth`: the header is
   * in {@link #authHeader}, out of sight of whatever prints the client.
   *
   * @internal
   */
  protected readonly opts: Omit<ClientOptions, 'auth'>

  /**
   * The `Authorization` header sent with every request. A private field, so
   * `console.log` / `util.inspect` / `JSON.stringify` of the client never show
   * it (#360).
   */
  readonly #authHeader: string

  constructor(opts: ODataV3ClientOptions) {
    // Read once: the value checked is the value kept.
    const { baseUrl, auth, serverTimezone, shape, timeout, signal, fetch, metadataIndex, validateOnWrite } = opts
    // The rules `validateConnection` applies to a Connection, from the same
    // helpers, so a client built directly passes no less: a non-empty http(s)
    // URL with no whitespace at its ends, query, fragment — each would send
    // every request elsewhere (#309, #320) — or credentials (#345), an IANA
    // zone and not a fixed offset (#345), a valid `shape` (#345).
    assertServiceRoot(baseUrl, 'opts.baseUrl')
    // `auth` arrives as a built header — `BasicAuth` refuses a `:` in the name —
    // and the header checked is the header sent.
    const header = assertAuthHeader(auth, 'opts.auth')
    assertServerTimezone(serverTimezone, 'opts.serverTimezone', 'ClientOptions.serverTimezone')
    this.checkedShape = assertShape(shape, 'opts.shape', 'ODataV3ClientOptions.shape')
    // Checked here as well as at each request (`requestWithRetry`), so a bad
    // policy fails at construction: a `maxRetries: NaN` would retry a
    // persistent 503 forever, `retry: true` fail with a TypeError (#308).
    assertRetryPolicy(opts.retry, 'opts.retry')
    // Checked at each request too (`prepareRequest`): a `'30s'`, `null`, `NaN`
    // or negative timeout was taken for "no timeout" and a call to a base that
    // stopped answering hung for good (#352).
    assertTimeout(timeout, 'opts.timeout')
    // Checked at each request too (`prepareRequest`), before its timer starts:
    // a signal that is no AbortSignal left the timer holding the process (#356).
    assertSignal(signal, 'opts.signal')
    assertFetch(fetch, 'opts.fetch')
    if (validateOnWrite && metadataIndex === undefined) {
      throw new InvalidArgumentError(
        'validateOnWrite requires metadataIndex (createClient loads it, or a SchemaSource; buildMetadataIndex for EDMX text, parseMetadataIndex for a stored one)',
        {
          argument: 'opts.metadataIndex',
        },
      )
    }
    // `auth` is left out of both copies: the header lives in #authHeader alone.
    const { auth: _auth, ...rest } = opts
    const kept: Omit<ClientOptions, 'auth'> = {
      ...rest,
      baseUrl: normalizeBaseUrl(baseUrl),
      serverTimezone,
    }
    // What was checked is what is kept, whether the spread read it again or not.
    for (const [key, value] of [
      ['timeout', timeout],
      ['signal', signal],
      ['fetch', fetch],
    ] as const) {
      if (value === undefined) delete kept[key]
      else (kept as Record<string, unknown>)[key] = value
    }
    this.opts = kept
    // The schema options as read above — an options object answering them
    // through getters (its prototype's among them) is not read again.
    const v3Opts: Omit<ODataV3ClientOptions, 'auth'> = { ...rest }
    if (metadataIndex === undefined) delete v3Opts.metadataIndex
    else v3Opts.metadataIndex = metadataIndex
    if (validateOnWrite === undefined) delete v3Opts.validateOnWrite
    else v3Opts.validateOnWrite = validateOnWrite
    this.v3Opts = v3Opts
    this.#authHeader = header
    this.functions = createFunctionsProxy(this) as WithInstanceRef<TFunctions>
  }

  /** Service root, normalized (no trailing slash). */
  get baseUrl(): string {
    return this.opts.baseUrl
  }

  /** IANA timezone of the 1С server (used for date round-tripping). */
  get serverTimezone(): string {
    return this.opts.serverTimezone
  }

  /** Runtime schema index (`ODataV3ClientOptions.metadataIndex`). */
  get metadataIndex(): MetadataIndex | undefined {
    return this.v3Opts.metadataIndex
  }

  /**
   * Effective DataShape — `opts.shape` (Connection-level override) or
   * `opts.metadataIndex?.shape` (codegen-emitted). Read by parser/write-
   * transform to apply `dateMode` / `int64Mode` transformations.
   *
   * @internal
   */
  get shape(): DataShape | undefined {
    return this.checkedShape ?? this.v3Opts.metadataIndex?.shape
  }

  /**
   * Internal: check and serialize a write payload, before any request of the
   * write — the `expectVersion` read included. With `validateOnWrite`, against
   * the codegen schema (forward-compat: an entity set the loaded
   * `entitySetToType` map does not list — a newer server schema — is not
   * checked); then into wire form, once (`serializeWriteBody`), which refuses a
   * number that is not finite anywhere in it (#303).
   *
   * @internal
   */
  prepareWrite(entitySet: string, body: unknown, method: 'POST' | 'PATCH' | 'PUT'): SerializedBody {
    this.validateAgainstSchema(entitySet, body, method)
    return new SerializedBody(serializeWriteBody(this.transformWriteBody(body, entitySet)))
  }

  /** `validateOnWrite`'s check of a write payload against its set's schema. @internal */
  private validateAgainstSchema(entitySet: string, body: unknown, method: 'POST' | 'PATCH' | 'PUT'): void {
    if (!this.v3Opts.validateOnWrite) return
    const schema = this.schemaForSet(entitySet)
    if (schema === undefined) return // no index / forward-compat unknown set — skip
    // `Nullable="false"` in 1С's EDMX is no write requirement: 1С fills a field a POST leaves out itself, and a
    // PATCH keeps what it holds (17.4, «PATCH … можно указывать только те свойства, которые необходимо обновить»).
    // A PUT carries the whole entity (17.4: «Для PUT-запроса необходимо указывать значения всех свойств
    // обновляемой сущности») — there a missing field is an issue, as before (#295). A `null` date goes as the empty
    // date of 1С unless dates pass as strings.
    const r = validateEntity(body as Record<string, unknown>, schema, {
      missing: method === 'PUT' ? 'required' : 'ignore',
      dateMode: this.shape?.dateMode === 'string' ? 'string' : 'date',
    })
    if (!r.ok) {
      throw new ValidationError(`Validation failed for ${entitySet}: ${r.errors.length} issue(s)`, { issues: r.errors })
    }
  }

  /**
   * Resolve the EntityType schema for an entity set via
   * `entitySetToType` → `schemas`. Returns `undefined` when there is no loaded
   * index, or for an entity set absent from it (forward-compat with a newer
   * server schema) — own keys only, per `schema-lookup.ts`. Shared by
   * `validateBeforeWrite` and `transformWriteBody`.
   *
   * @internal
   */
  private schemaForSet(entitySet: string): EntitySchema | undefined {
    return schemaOfSet(this.v3Opts.metadataIndex, entitySet)
  }

  /**
   * Internal: transform a write body into wire form. Three-level rule:
   *
   * 1. Effective `dateMode: 'string'` → dates pass through untouched (the
   *    `DataShape` contract promises the write path does not touch
   *    Edm.DateTime fields); with a schema, a grouped ValueStorage is still
   *    split into its wire halves — that is no date (#293).
   * 2. Schema available (metadataIndex + known entity set) → schema-driven
   *    `transformDatesToWire`: `Date` → naive ISO in `serverTimezone`,
   *    `null` → `ONEC_EMPTY_DATE` sentinel, recursion into tabular parts;
   *    fields missing from the schema fall back to the value heuristic.
   * 3. No schema (no metadataIndex, or unknown entity set — forward-compat
   *    with newer server schemas) → value heuristic
   *    `transformDateValuesUntyped`: every `Date` instance → naive ISO in
   *    `serverTimezone`; `null` left as-is (no sentinel without a schema —
   *    pass `ONEC_EMPTY_DATE` explicitly to clear a date).
   *
   * `body === undefined` (DELETE) and non-object bodies pass through.
   *
   * @internal
   */
  private transformWriteBody(body: unknown, entitySet: string): unknown {
    if (body === undefined) return undefined
    if (typeof body !== 'object' || body === null) return body
    const stringDates = this.shape?.dateMode === 'string'
    const idx = this.v3Opts.metadataIndex
    const schema = this.schemaForSet(entitySet)
    if (idx === undefined || schema === undefined) {
      return stringDates ? body : transformDateValuesUntyped(body, this.opts.serverTimezone)
    }
    const dated = stringDates
      ? (body as Record<string, unknown>)
      : transformDatesToWire(body as Record<string, unknown>, schema, this.opts.serverTimezone, idx, 'date')
    return splitValueStorages(dated, schema, idx)
  }

  query<T = Record<string, unknown>>(entitySet: string): V3QueryBuilder<T> {
    return new V3QueryBuilder<T>(entitySet, this)
  }

  entity<T = Record<string, unknown>>(entitySet: string): V3EntitySetHandle<T>
  entity<T = Record<string, unknown>>(entitySet: string, key: EntityKey): V3EntityHandle<T>
  entity<T = Record<string, unknown>>(entitySet: string, key?: EntityKey): V3EntitySetHandle<T> | V3EntityHandle<T> {
    if (key === undefined) return new V3EntitySetHandle<T>(this, entitySet)
    return new V3EntityHandle<T>(this, entitySet, key)
  }

  /** Typed handle for document operations on a specific record. Spec §4.5. */
  document(entitySet: string, key: string): V3DocumentHandle {
    return new V3DocumentHandle(this, entitySet, key)
  }

  /**
   * Typed handle for register-style entity sets (Accumulation / Information /
   * Accounting / Calculation registers). Spec §4.7. Provides:
   *   - `recordsets()` — query the parent register EntitySet
   *   - `records()` — query `<set>_RecordType` (per-record movements)
   *   - `balance()` / `turnovers()` / `sliceLast()` / etc. — virtual-table FI wrappers
   */
  register<T = Record<string, unknown>>(entitySet: string): RegisterHelper<T> {
    return new RegisterHelper<T>(this, entitySet)
  }

  /**
   * Raw GET via transport. Used by V3QueryBuilder/V3EntityHandle.
   *
   * `extraHeaders` are a handle's `.withHeader(...)`, carried by the read an
   * `expectVersion` write makes first (#331) — see {@link readHeaders}.
   *
   * @internal
   */
  async transportGet(
    url: string,
    callOpts: RequestOptions,
    accept = NOMETADATA_JSON,
    extraHeaders: Record<string, string> = {},
  ) {
    return requestWithRetry(
      {
        method: 'GET',
        url,
        headers: this.readHeaders(accept, extraHeaders),
        ...(callOpts.signal !== undefined ? { signal: callOpts.signal } : {}),
      },
      this.callTransportOpts(callOpts),
    )
  }

  /**
   * Internal: serialize JSON body and run a write request through retry pipeline.
   *
   * `extraHeaders` (from `.withHeader(...)`) are merged case-insensitively; the
   * library-managed `Content-Type` goes LAST in the merge so it wins against any
   * user override. Content-Length is left to fetch/undici (a manual one is a
   * forbidden header undici rejects), except an explicit `0` on a body-less write.
   */
  private async transportWrite(
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    body: unknown,
    callOpts: RequestOptions,
    entitySet: string,
    extraHeaders: Record<string, string> = {},
    accept = NOMETADATA_JSON,
  ): Promise<{ status: number; statusText: string; body: string; headers: Record<string, string> }> {
    // A body `prepareWrite` serialized goes as it is; any other one is transformed and serialized here — bigint
    // as its wire string, a non-finite number refused (Date can't be fixed by a replacer — toJSON runs before it;
    // dates are handled in transformWriteBody).
    const transformed = body instanceof SerializedBody ? body : this.transformWriteBody(body, entitySet)
    const serialized =
      transformed instanceof SerializedBody
        ? transformed.json
        : transformed !== undefined
          ? serializeWriteBody(transformed)
          : ''
    // Library-managed headers go LAST so they win the case-insensitive merge,
    // overriding any user attempt to set them via withHeader(). For a body
    // request we set ONLY Content-Type and let fetch/undici derive Content-Length
    // from the body: a manually-set Content-Length is a forbidden fetch header
    // that undici rejects (UND_ERR_INVALID_ARG: "invalid content-length header")
    // once it conflicts with the one undici computes — e.g. behind a ProxyAgent.
    // For a body-less write we keep an explicit `Content-Length: 0` (there is no
    // body for undici to measure), which 1С's IIS host wants to avoid a 411.
    // A reply `readFormat` asked `minimalmetadata` for is library-managed too: a `create()` carries it in
    // `Accept` alone, and a `withHeader('Accept', …)` over it would cost the ValueStorage its `_Type` (#289).
    const libraryManaged: Record<string, string> = {
      ...(transformed !== undefined ? { 'Content-Type': 'application/json' } : { 'Content-Length': '0' }),
      ...(accept !== NOMETADATA_JSON ? { Accept: accept } : {}),
    }
    const headers = mergeHeadersCaseInsensitive(this.baseHeaders(), extraHeaders, libraryManaged)
    if (transformed !== undefined) {
      // Content-Length is platform-managed on a body write — drop any caller-set
      // one (from withHeader/extraHeaders) so the forbidden header undici can
      // reject never reaches fetch. The body-less branch instead pins it to `0`.
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-length') delete headers[key]
      }
    }
    return requestWithRetry(
      {
        method,
        url,
        headers,
        ...(transformed !== undefined && serialized !== undefined ? { body: serialized } : {}),
        ...(callOpts.signal !== undefined ? { signal: callOpts.signal } : {}),
      },
      this.callTransportOpts(callOpts),
    )
  }

  /** POST with JSON body. @internal */
  async transportPost(
    url: string,
    body: unknown,
    callOpts: RequestOptions,
    entitySet: string,
    extraHeaders: Record<string, string> = {},
    accept = NOMETADATA_JSON,
  ) {
    return this.transportWrite('POST', url, body, callOpts, entitySet, extraHeaders, accept)
  }

  /** PATCH with JSON body. @internal */
  async transportPatch(
    url: string,
    body: unknown,
    callOpts: RequestOptions,
    entitySet: string,
    extraHeaders: Record<string, string> = {},
    accept = NOMETADATA_JSON,
  ) {
    return this.transportWrite('PATCH', url, body, callOpts, entitySet, extraHeaders, accept)
  }

  /** PUT with JSON body. @internal */
  async transportPut(
    url: string,
    body: unknown,
    callOpts: RequestOptions,
    entitySet: string,
    extraHeaders: Record<string, string> = {},
    accept = NOMETADATA_JSON,
  ) {
    return this.transportWrite('PUT', url, body, callOpts, entitySet, extraHeaders, accept)
  }

  /** DELETE without body — explicit `Content-Length: 0` for IIS. @internal */
  async transportDelete(
    url: string,
    callOpts: RequestOptions,
    entitySet: string,
    extraHeaders: Record<string, string> = {},
  ) {
    return this.transportWrite('DELETE', url, undefined, callOpts, entitySet, extraHeaders)
  }

  /**
   * GET via transport (used by `.raw()`). Honors timeout, client signal, and
   * hooks but skips retry by design — `.raw()` is single-attempt. Returns a
   * synthesized `Response` from the parsed body so consumers retain the native
   * Response API.
   *
   * @internal
   */
  async transportFetch(url: string, callOpts: RequestOptions): Promise<Response> {
    const raw = await request(
      {
        method: 'GET',
        url,
        headers: this.baseHeaders(),
        ...(callOpts.signal !== undefined ? { signal: callOpts.signal } : {}),
      },
      this.callTransportOpts(callOpts),
    )
    return new Response(raw.body, {
      status: raw.status,
      statusText: raw.statusText,
      headers: raw.headers,
    })
  }

  /**
   * GET that returns the native `Response` with `body` left as an unread
   * `ReadableStream` — used by `readStream` for binary content
   * (`ХранилищеЗначения`).
   *
   * The standard `transportFetch`/`request` path buffers via `response.text()`,
   * which corrupts non-UTF-8 byte sequences (JPEG, PDF, XDTO, etc.). This
   * method goes through core's `requestStream`, which honours the same
   * per-call timeout, signal-combine, and hooks as `request()` — only the
   * body-consumption strategy differs.
   *
   * NOT integrated with retry by design — streaming + retry has body-replay
   * semantics that don't apply to V3's read-only stream endpoints.
   *
   * @internal
   */
  async transportStream(url: string, callOpts: RequestOptions): Promise<Response> {
    const result = await requestStream(
      {
        method: 'GET',
        url,
        headers: this.baseHeaders(),
        ...(callOpts.signal !== undefined ? { signal: callOpts.signal } : {}),
      },
      this.callTransportOpts(callOpts),
    )
    return result.response
  }

  /**
   * The headers of a GET: {@link baseHeaders}, its `Accept` replaced —
   * case-insensitively — only where `readFormat` asked for another format than
   * the default; a default read sends `baseHeaders()` exactly as it did.
   * `extraHeaders` (a handle's `withHeader()` ones) merge case-insensitively
   * over them, as on a write, but under what the library manages on a read:
   * the `Accept` of the format the reply is parsed in, and no `Content-Length`
   * on a request without a body (one undici may refuse).
   */
  private readHeaders(accept: string, extraHeaders: Record<string, string> = {}): Record<string, string> {
    if (Object.keys(extraHeaders).length === 0) {
      return accept === NOMETADATA_JSON
        ? this.baseHeaders()
        : mergeHeadersCaseInsensitive(this.baseHeaders(), { Accept: accept })
    }
    const headers = mergeHeadersCaseInsensitive(this.baseHeaders(), extraHeaders, { Accept: accept })
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-length') delete headers[key]
    }
    return headers
  }

  protected baseHeaders(): Record<string, string> {
    return {
      ...V3_BASE_HEADERS,
      Authorization: this.#authHeader,
    }
  }

  /**
   * The transport options of one call: the client's defaults, overridden by
   * the call's own — except the signal. The call's `signal` travels with the
   * request itself and the client's stays here, so the transport combines both
   * (`AbortSignal.any`): either one aborts the call. A `timeout` or `retry`
   * the call holds as `undefined` (untyped code: `{ timeout: opts.timeout }`)
   * leaves the client's in place — a spread would put `undefined` over it,
   * and the call would run with no timeout and no retries (#352). The
   * client's `fetch` is never overridden by a call: `RequestOptions` has no
   * `fetch`, and one an untyped call carries (`undefined` among them) would
   * send the request past the client's proxy or TLS.
   */
  private callTransportOpts(callOpts: RequestOptions) {
    // Own fields only, as the spread always took them: the rest pick from that copy.
    const { signal: _callSignal, fetch: _callFetch, ...own } = callOpts as RequestOptions & { fetch?: unknown }
    const { timeout, retry, ...overrides } = own
    return {
      ...this.transportOpts(),
      ...overrides,
      ...(timeout !== undefined ? { timeout } : {}),
      ...(retry !== undefined ? { retry } : {}),
    }
  }

  protected transportOpts() {
    const { signal, timeout, retry, hooks, fetch } = this.opts
    return {
      ...(signal !== undefined ? { signal } : {}),
      ...(fetch !== undefined ? { fetch } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      ...(retry !== undefined ? { retry } : {}),
      ...(hooks !== undefined ? { hooks } : {}),
    }
  }
}

/**
 * Merge header objects with case-insensitive deduplication: keys that
 * differ only in case are treated as the same header, and the later
 * occurrence wins (both name-case and value). Preserves the casing of
 * whichever override came last.
 *
 * The default JS spread `{ ...a, ...b }` is case-sensitive — `Authorization`
 * and `authorization` would both end up in the final object and the HTTP
 * transport would send two distinct headers, with server-side resolution
 * undefined. This helper guards against that.
 *
 * @internal
 */
export function mergeHeadersCaseInsensitive(...sources: readonly Record<string, string>[]): Record<string, string> {
  const out: Record<string, string> = {}
  const lowerToActual = new Map<string, string>()
  for (const source of sources) {
    for (const [k, v] of Object.entries(source)) {
      const lower = k.toLowerCase()
      const existing = lowerToActual.get(lower)
      if (existing !== undefined) delete out[existing]
      out[k] = v
      lowerToActual.set(lower, k)
    }
  }
  return out
}
