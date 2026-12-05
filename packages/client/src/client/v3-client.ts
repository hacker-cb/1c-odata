// packages/client/src/client/v3-client.ts

import { assertAuthHeader } from '../auth/basic.js'
import { assertServerTimezone, assertServiceRoot, assertShape, type Connection, type DataShape } from '../connection.js'
import { InvalidArgumentError } from '../errors.js'
import type { ODataV3FunctionsBase, WithInstanceRef } from '../functions.js'
import type { SchemaRefreshedEvent } from '../hooks/types.js'
import { requestWithRetry } from '../http/retry.js'
import { request, requestStream } from '../http/transport.js'
import { noteSchemaLoadedAt, requireSetSchema } from '../query/schema-check.js'
import { RegisterHelper } from '../register.js'
import { type SchemaFingerprint, schemaFingerprint } from '../schema/fingerprint.js'
import { schemaKey } from '../schema/key.js'
import type { Schema, SchemaSource } from '../schema/source.js'
import { type EntityKey, NOMETADATA_JSON, normalizeBaseUrl } from '../url-builder.js'
import { type EntitySchema, type MetadataIndex, ValidationError, validateEntity } from '../validate.js'
import { SerializedBody, serializeWriteBody, splitValueStorages, transformToWire } from '../write-transform.js'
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
 * V3-specific client options. Extends core's `ClientOptions` with the schema
 * every value is read and written by — a runtime `MetadataIndex`.
 *
 * @public
 */
export interface ODataV3ClientOptions extends ClientOptions {
  /**
   * Runtime schema index — required: every value of a reply is read, and every
   * field of a write body written, by the type it declares; a set it does not
   * hold is refused before the request. Any source conforming to the
   * `MetadataIndex` contract works: an index a `SchemaSource` built from a live
   * `$metadata` (`createClient` passes it), one built from EDMX text
   * (`buildMetadataIndex`), or a revived entry (`parseMetadataIndex`).
   */
  metadataIndex: MetadataIndex
  /**
   * Opt-in: when `true`, every `.create()` / `.patch()` / `.put()` runs
   * `validateEntity` against the corresponding schema BEFORE issuing the
   * HTTP request. For `.create()` and `.patch()` a field the body leaves out
   * is no issue — 1С fills it, or keeps it (`Nullable="false"` in its EDMX is
   * no write requirement); `.put()` carries the whole entity, as 1С requires of
   * a PUT (17.4), so a missing non-nullable field is an issue there. A `null`
   * in a non-nullable `Edm.DateTime` goes as the empty date; a `null` in
   * another non-nullable field, or a string
   * past `maxLength`, is an issue. Defaults to `false`.
   */
  validateOnWrite?: boolean
  /**
   * How numbers are shaped — `int64Mode`, `decimalMode` (`DataShape`); absent:
   * `DEFAULT_SHAPE`. A setting of the client, not of the schema: one index
   * serves clients with different shapes. `clientOptionsFromConnection`
   * forwards a connection's `shape` here.
   *
   * @example
   * ```ts
   * // a client reading Edm.Int64 as bigint and fractional numbers as their exact text:
   * const client = new ODataV3Client({
   *   baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex,
   *   shape: { int64Mode: 'bigint', decimalMode: 'string' },
   * })
   * ```
   *
   * @public
   */
  shape?: DataShape
}

/**
 * The checks the constructor makes of `opts.metadataIndex` — its lookup tables present, and no `shape` in it:
 * one 0.13 built carries its data shape, which the client would read past without a word (a stored
 * `int64Mode: 'bigint'` read as numbers). The rest of the index is trusted as a `MetadataIndex`;
 * `parseMetadataIndex` checks a stored one whole.
 */
function assertIndexShape(index: unknown): asserts index is MetadataIndex {
  const o = index as Record<string, unknown> | null
  const table = (k: string) => typeof o?.[k] === 'object' && o[k] !== null && !Array.isArray(o[k])
  if (
    typeof index !== 'object' ||
    o === null ||
    typeof o.schemaNamespace !== 'string' ||
    !table('schemas') ||
    !table('entitySetToType')
  ) {
    throw new InvalidArgumentError(
      'metadataIndex is required: the client reads and writes every value by the schema — use createClient, which loads it, or pass buildMetadataIndex(edmxXml) / parseMetadataIndex(stored)',
      { argument: 'opts.metadataIndex', received: index },
    )
  }
  if (o.shape !== undefined) {
    throw new InvalidArgumentError(
      'metadataIndex carries a shape (built by 0.13): since 0.14 the index holds none — rebuild it (buildMetadataIndex, a SchemaSource) and pass the shape as ODataV3ClientOptions.shape / Connection.shape',
      { argument: 'opts.metadataIndex.shape', received: o.shape },
    )
  }
}

let bindSchema: (client: ODataV3Client<unknown>, source: SchemaSource, conn: Connection, schema: Schema) => void
let adoptSchema: (
  client: ODataV3Client<unknown>,
  schema: Schema,
  detail: Pick<SchemaRefreshedEvent, 'cause' | 'entitySet' | 'fields'>,
) => void

/**
 * Bind `client` to `source`: it reads its schema from it at each call
 * (`ODataV3Client.schema`), starting with `schema`, the snapshot it was made
 * with. `conn` — the connection, checked — is what it reads it by; kept in a
 * private field, out of sight of whatever prints the client. `createClient`'s.
 *
 * @internal
 */
export function bindClientSchema(
  client: ODataV3Client<unknown>,
  source: SchemaSource,
  conn: Connection,
  schema: Schema,
): void {
  bindSchema(client, source, conn, schema)
}

/**
 * Make `schema` the one `client` reads by from now on, and tell its
 * `hooks.schemaRefreshed` with `detail` — a schema refreshed for a reply of
 * 1С (`cause: 'response'`, #370) goes through here, as one a client notices in
 * its source does.
 *
 * @internal
 */
export function adoptClientSchema(
  client: ODataV3Client<unknown>,
  schema: Schema,
  detail: Pick<SchemaRefreshedEvent, 'cause' | 'entitySet' | 'fields'>,
): void {
  adoptSchema(client, schema, detail)
}

/**
 * What a call reads its reply by — the client's zone and shape, and its
 * schema as it stands when the call starts, read once: a call is built and
 * its reply read by one snapshot, a refresh landing while it is under way
 * notwithstanding. For `parseOptsFor`.
 *
 * @internal
 */
export function schemaView(client: ODataV3Client<unknown>): SchemaView {
  const { index, loadedAt } = client.schema
  return { serverTimezone: client.serverTimezone, metadataIndex: index, shape: client.shape, loadedAt }
}

/** What {@link schemaView} answers: one call's zone, shape and snapshot — its index and when it was loaded. @internal */
export interface SchemaView {
  serverTimezone: string
  metadataIndex: MetadataIndex
  shape: DataShape | undefined
  loadedAt: number
}

/** The user name of a `Basic` header — `''` for a header of another scheme, or one that does not decode. */
function basicUser(header: string): string {
  const m = /^Basic\s+(\S+)$/i.exec(header)
  if (m === null) return ''
  const decoded = Buffer.from(m[1] as string, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  return colon < 0 ? '' : decoded.slice(0, colon)
}

/** How often (ms) at most a client asks its source for a background load past `ttl`. */
const LOAD_ASK_INTERVAL = 1000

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
 * Always built with a schema (`metadataIndex`): `createClient` loads it from
 * the base's `$metadata`; `buildMetadataIndex` builds one from EDMX text you
 * hold, `parseMetadataIndex` revives a stored one. Entity sets are queried by
 * name with `query<T>(...)`, the row type `T` the caller's own.
 *
 * @example
 * ```ts
 * const client = new ODataV3Client({
 *   baseUrl: 'http://1c.example.com/base/odata/standard.odata',
 *   auth: BasicAuth({ username: 'user', password: 'pass' }),
 *   serverTimezone: 'Europe/Moscow',
 *   metadataIndex: buildMetadataIndex(edmxXml),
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

  /** When the client was made — the `loadedAt` of the schema of a client given its index alone. */
  readonly #createdAt = Date.now()

  /** The source the client reads its schema from, and the connection it reads it with — `createClient`'s. */
  #binding: { source: SchemaSource; conn: Connection } | undefined

  /** The snapshot the client reads by — the last it read; made lazily for a client with no source. */
  #schema: Schema | undefined

  /** Not before this (epoch ms) does the client ask its source for a background load past `ttl` again. */
  #nextLoadAt = 0

  static {
    bindSchema = (client, source, conn, schema) => {
      client.#binding = { source, conn }
      client.#schema = schema
      noteSchemaLoadedAt(schema.index, schema.loadedAt)
    }
    adoptSchema = (client, schema, detail) => client.#adopt(schema, detail)
  }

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
    assertIndexShape(metadataIndex)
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
    const v3Opts: Omit<ODataV3ClientOptions, 'auth'> = { ...rest, metadataIndex }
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

  /**
   * The schema the client reads and writes by, as of now — the index of
   * {@link schema}.
   */
  get metadataIndex(): MetadataIndex {
    return this.#current().index
  }

  /**
   * The snapshot of the schema the client reads and writes by, as of now:
   * its `index`, `fingerprint` (record it to tell later which schema a read ran
   * under) and `loadedAt`.
   *
   * - **A client of `createClient`** reads its `SchemaSource`'s snapshot: once
   *   the source holds a new one — `refresh()`, a load past `ttl`, another
   *   client's refresh — the client reads by it from its next call on, and
   *   tells `hooks.schemaRefreshed`. A call past `ttl` starts the source's
   *   background load, as `get` does; no call waits for it. A schema the
   *   source forgot (`delete()`) leaves the client on the last one it read.
   * - **A client given its index alone** (`new ODataV3Client({ metadataIndex })`)
   *   reads by it for good: `loadedAt` is when the client was made, `key` its
   *   service root and the user name of its `Basic` header.
   *
   * A request is never refreshed for: a name of it the schema lacks is an
   * `UnknownSchemaNameError` before the request.
   */
  get schema(): Schema {
    return this.#current()
  }

  /** The snapshot read at each call — the source's where the client is bound to one (see {@link schema}). */
  #current(): Schema {
    const binding = this.#binding
    if (binding === undefined) {
      this.#schema ??= this.#ownSchema()
      return this.#schema
    }
    const { source, conn } = binding
    const current = source.peek(conn)
    if (current !== undefined) {
      // Past `ttl`: the source loads anew in the background, as `get` does — its window and joining decide
      // whether it does. Asked at most once a second by this client, not at each of the reads a call makes; with
      // the client's `fetch`, as the first load was.
      const now = Date.now()
      // A client whose own signal has aborted makes no requests: none for the schema either.
      if (now - current.loadedAt >= source.ttl && now >= this.#nextLoadAt && this.opts.signal?.aborted !== true) {
        this.#nextLoadAt = now + LOAD_ASK_INTERVAL
        const fetch = this.opts.fetch
        source.get(conn, fetch !== undefined ? { fetch } : {}).catch(() => {
          // Told to the source's `onEvent` as `load-failed`; the snapshot in memory stays.
        })
      }
      if (current !== this.#schema) this.#adopt(current, { cause: 'source' })
    }
    return this.#schema as Schema
  }

  /** The snapshot of a client given its index alone: made when it is first read, `loadedAt` the client's making. */
  #ownSchema(): Schema {
    const index = this.v3Opts.metadataIndex
    const loadedAt = this.#createdAt
    noteSchemaLoadedAt(index, loadedAt)
    return Object.freeze({
      key: schemaKey({ baseUrl: this.opts.baseUrl, auth: { username: basicUser(this.#authHeader) } }),
      index,
      loadedAt,
      get fingerprint(): SchemaFingerprint {
        return schemaFingerprint(index)
      },
    })
  }

  /**
   * Read by `next` from now on, and tell `hooks.schemaRefreshed` — once: the
   * one call that sees the change first. Not waited for; what the hook throws
   * or rejects with is dropped.
   */
  #adopt(next: Schema, detail: Pick<SchemaRefreshedEvent, 'cause' | 'entitySet' | 'fields'>): void {
    const previous = this.#schema
    if (next === previous) return
    this.#schema = next
    noteSchemaLoadedAt(next.index, next.loadedAt)
    // The options kept hold the index the client was made with: the new one there, so the old one is let go.
    this.v3Opts.metadataIndex = next.index
    ;(this.opts as { metadataIndex?: MetadataIndex }).metadataIndex = next.index
    if (previous === undefined) return
    try {
      const hooks = this.opts.hooks
      if (typeof hooks?.schemaRefreshed !== 'function') return
      const event: SchemaRefreshedEvent = {
        key: next.key,
        previous,
        current: next,
        cause: detail.cause,
        ...(detail.entitySet !== undefined ? { entitySet: detail.entitySet } : {}),
        ...(detail.fields !== undefined ? { fields: Object.freeze([...detail.fields]) } : {}),
      }
      // Called on `hooks`, as the transport calls the other hooks: a method of a logger keeps its `this`.
      const result: unknown = hooks.schemaRefreshed(event)
      if (result !== null && typeof result === 'object' && typeof (result as Promise<void>).then === 'function') {
        ;(result as Promise<void>).then(undefined, () => {})
      }
    } catch {
      // A hook's error never breaks the call that noticed the change.
    }
  }

  /**
   * The client's DataShape — `opts.shape` as the constructor checked it;
   * `undefined` for none (`DEFAULT_SHAPE` applies). Read by parser/write-
   * transform to apply `int64Mode` / `decimalMode`.
   *
   * @internal
   */
  get shape(): DataShape | undefined {
    return this.checkedShape
  }

  /**
   * Internal: check and serialize a write payload, before any request of the
   * write — the `expectVersion` read included. A set the schema does not hold
   * is refused (`requireSetSchema`); with `validateOnWrite` the payload is
   * checked against the set's schema; then put into wire form, once
   * (`serializeWriteBody`), which refuses a field the schema does not declare
   * and a number that is not finite anywhere in it (#303).
   *
   * @internal
   */
  prepareWrite(entitySet: string, body: unknown, method: 'POST' | 'PATCH' | 'PUT'): SerializedBody {
    // The set's schema found once, for the check, the transform and the serialization alike.
    const { schema } = requireSetSchema(this.metadataIndex, entitySet)
    this.validateAgainstSchema(entitySet, schema, body, method)
    return new SerializedBody(this.serializeForSet(body, schema))
  }

  /** A write body in wire form, checked against `schema` — its set's. @internal */
  private serializeForSet(body: unknown, schema: EntitySchema): string | undefined {
    return serializeWriteBody(this.transformWriteBody(body, schema), schema, this.metadataIndex)
  }

  /** `validateOnWrite`'s check of a write payload against its set's schema. @internal */
  private validateAgainstSchema(
    entitySet: string,
    schema: EntitySchema,
    body: unknown,
    method: 'POST' | 'PATCH' | 'PUT',
  ): void {
    if (!this.v3Opts.validateOnWrite) return
    // `Nullable="false"` in 1С's EDMX is no write requirement: 1С fills a field a POST leaves out itself, and a
    // PATCH keeps what it holds (17.4, «PATCH … можно указывать только те свойства, которые необходимо обновить»).
    // A PUT carries the whole entity (17.4: «Для PUT-запроса необходимо указывать значения всех свойств
    // обновляемой сущности») — there a missing field is an issue, as before (#295). A `null` date goes as the empty
    // date of 1С unless dates pass as strings.
    const r = validateEntity(body as Record<string, unknown>, schema, {
      missing: method === 'PUT' ? 'required' : 'ignore',
    })
    if (!r.ok) {
      throw new ValidationError(`Validation failed for ${entitySet}: ${r.errors.length} issue(s)`, { issues: r.errors })
    }
  }

  /**
   * Internal: transform a write body into wire form by its set's schema —
   * `transformToWire` (every declared field by its type: dates, integers,
   * fractional numbers, GUIDs; a value of another kind refused by its path),
   * then `splitValueStorages` (a grouped ValueStorage into its wire halves,
   * #293). `body === undefined` (DELETE) and non-object bodies pass through.
   *
   * @internal
   */
  private transformWriteBody(body: unknown, schema: EntitySchema): unknown {
    if (body === undefined) return undefined
    if (typeof body !== 'object' || body === null) return body
    const idx = this.metadataIndex
    const wire: unknown = transformToWire(body as Record<string, unknown>, schema, this.opts.serverTimezone, idx)
    // A body whose `toJSON` returned no object (`undefined`, `null`, a scalar) goes as it returned.
    if (typeof wire !== 'object' || wire === null || Array.isArray(wire)) return wire
    return splitValueStorages(wire as Record<string, unknown>, schema, idx)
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
    // A body `prepareWrite` serialized goes as it is; any other one is transformed and serialized here, checked
    // against its set's schema — bigint as its wire string, a non-finite number refused (Date can't be fixed by a
    // replacer — toJSON runs before it; dates are handled in transformWriteBody).
    // Every write goes to a set the schema holds — the backstop of the checks its caller made before any request.
    const { schema } = requireSetSchema(this.metadataIndex, entitySet)
    const transformed =
      body instanceof SerializedBody || body === undefined
        ? body
        : new SerializedBody(this.serializeForSet(body, schema))
    const serialized = transformed instanceof SerializedBody ? transformed.json : ''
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
