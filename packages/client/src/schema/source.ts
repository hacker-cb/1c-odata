import {
  assertFetch,
  assertRetryPolicy,
  assertSignal,
  assertTimeout,
  type FetchLike,
  type RetryPolicy,
} from '../client/options.js'
import { assertConnection, type Connection, pinConnection } from '../connection.js'
import { InvalidArgumentError } from '../errors.js'
import { settleWithin } from '../http/transport.js'
import { parseMetadataIndex } from '../parse-metadata-index.js'
import { noteSchemaLoadedAt } from '../query/schema-check.js'
import type { MetadataIndex } from '../validate.js'
import { fetchMetadataIndex } from './fetch.js'
import { INDEX_FORMAT_VERSION, type SchemaFingerprint, schemaFingerprint } from './fingerprint.js'
import { schemaKey } from './key.js'

/** Default {@link SchemaSourceOptions.ttl}: 24 h. */
const DEFAULT_TTL = 86_400_000
/** Default {@link SchemaSourceOptions.refreshWindow}: 60 s. */
const DEFAULT_REFRESH_WINDOW = 60_000
/** How long a store's `get` / `set` may take before it counts as failed (ms). */
const STORE_TIMEOUT = 10_000
/** The version of what a {@link SchemaStore} value holds — beside `INDEX_FORMAT_VERSION`. */
const STORE_FORMAT_VERSION = 1

/**
 * Where a {@link SchemaSource} keeps schemas outside the process — a file, a
 * database, a cache server; connect your own. The value is JSON text the
 * source writes and reads itself: the format version, the key, when the
 * schema was loaded from 1С, the index. A value of another format version, of
 * another key or older than the source's `ttl` reads as a miss.
 *
 * A `get` that throws, rejects or takes over 10 s reads as a miss; a `set`
 * that does leaves the load it follows intact; both reach `onEvent` as
 * `store-error`. Keys
 * carry the service root and the user name (no password): hash them where
 * the store's own keys should not show them.
 *
 * One source writes a key in order — a write waits for the one before it,
 * however long that takes. Sources in different processes share no order:
 * the store holds the last write to land, and a source never takes a stored
 * schema older than the one it holds.
 *
 * @public
 */
export interface SchemaStore {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
}

/**
 * One base's schema as a {@link SchemaSource} holds it — a snapshot never
 * changed: a refresh makes a new one.
 *
 * @public
 */
export interface Schema {
  /** The cache key: service root and user name. */
  readonly key: string
  /** Frozen, as deep as it goes: every client of the schema reads the same one. */
  readonly index: MetadataIndex
  /** Computed on first read, then kept. */
  readonly fingerprint: SchemaFingerprint
  /** When it was loaded from 1С (epoch ms) — from a store, the time of that load, not of the read. */
  readonly loadedAt: number
}

/** Why a {@link SchemaSource} loads: none in memory yet, the one in memory past its `ttl`, or `refresh()`. */
export type SchemaLoadReason = 'initial' | 'expired' | 'refresh'

/**
 * What a {@link SchemaSource} tells its `onEvent`.
 *
 * - `loaded` — a new schema is in memory, `from` 1С or the store.
 * - `load-failed` — a load from 1С failed; a schema in memory before it stays.
 * - `store-error` — the store's `get` or `set` failed, or what `get` gave is
 *   no value this source wrote; the load went on without it.
 *
 * @public
 */
export type SchemaEvent =
  | { type: 'loaded'; key: string; reason: SchemaLoadReason; from: '1c' | 'store'; schema: Schema }
  | { type: 'load-failed'; key: string; reason: SchemaLoadReason; error: unknown }
  | { type: 'store-error'; key: string; operation: 'get' | 'set'; error: unknown }

/**
 * Options for {@link SchemaSource}.
 *
 * @public
 */
export interface SchemaSourceOptions {
  /**
   * How long a schema is fresh, ms. Default: 86 400 000 (24 h); `Infinity` —
   * never stale. Past it `get` still answers with the schema at once and
   * loads a new one in the background. A stored value older than it is a
   * miss. 1С sends `$metadata` with no `ETag` / `Last-Modified`, so age is
   * all freshness can go by.
   */
  ttl?: number
  /**
   * The window of automatic loads, ms — default 60 000. A background load
   * past `ttl` starts no sooner than this after the previous attempt ended,
   * and it is the window to pass to `refresh({ ifOlderThan })` for a refresh
   * made on the library's own initiative.
   */
  refreshWindow?: number
  /** Schemas outside the process — none by default. */
  store?: SchemaStore
  /**
   * `$metadata` download timeout, ms, per attempt. Default 120 000 — it is
   * 10+ MB on real bases; `0` — none.
   */
  timeout?: number
  /**
   * Retry policy of the `$metadata` download. Default
   * `DEFAULT_METADATA_RETRY_POLICY`; `false` — a single attempt.
   */
  retry?: RetryPolicy | false
  /**
   * The `fetch` to download `$metadata` with — `globalThis.fetch`, read at the
   * request, where left out. A `get` / `refresh` that starts a load may name
   * its own.
   */
  fetch?: FetchLike
  /** Told what the source does; an exception it throws, or a promise it returns rejecting, is dropped. */
  onEvent?: (event: SchemaEvent) => unknown
}

/** Options of {@link SchemaSource.get}. */
export interface SchemaGetOptions {
  /**
   * Stops this call's wait, not the load itself: a load is shared, and goes
   * on for whoever else waits and for the cache. Already aborted — nothing
   * starts.
   */
  signal?: AbortSignal
  /** The `fetch` of the load this call starts, over the source's — not of a load it joins. */
  fetch?: FetchLike
}

/** The option objects of the client's own refresh for a reply (`readReply`, #370), whatever their `ifOlderThan`. */
const SELF_HEALING = new WeakSet<object>()

/**
 * `opts` marked as the client's self-healing refresh: it joins any load under
 * way, as a refresh with `ifOlderThan` does — its `refreshWindow` may be `0`,
 * which would otherwise read as an explicit refresh (#384). Not in the
 * public entry: `readReply`'s, re-exported by `@1c-odata/client/internal`
 * for tests.
 */
export function selfHealing<T extends SchemaRefreshOptions>(opts: T): T {
  SELF_HEALING.add(opts)
  return opts
}

/** Options of {@link SchemaSource.refresh}. */
export interface SchemaRefreshOptions extends SchemaGetOptions {
  /**
   * Load only where the last attempt from 1С ended at least this long ago
   * (ms); default `0` — always load. Within it, the schema in memory comes
   * back as it is — or, where that attempt failed and was made with this
   * call's password, its error is thrown again, with no request.
   */
  ifOlderThan?: number
}

interface Entry {
  schema?: Schema
  loading?: Load | undefined
  /** When the last load attempt from 1С ended (epoch ms), and how it failed where it did. */
  attemptEndedAt?: number
  attemptError?: { error: unknown; password: string } | undefined
}

interface Load {
  promise: Promise<Schema>
  /** The password it runs with: a call with another one neither joins it nor takes its error. */
  password: string
  /** Set once the load went past the store to 1С — what a `refresh()` may join. */
  from1c: boolean
  /** When its request left for 1С — the source's tick then (`#tick`); `0` until it does. */
  wentAt: number
  /** Started by an explicit `refresh()` (`ifOlderThan` 0): another explicit one joins it whenever it began. */
  explicit: boolean
}

/**
 * The schemas of 1С bases, kept in memory per service root and user name,
 * loaded from `$metadata` when needed.
 *
 * - **One load at a time.** Every call wanting a base's schema while it loads
 *   — `get`, a background load, `refresh` with `ifOlderThan` — waits for that
 *   one download. An explicit `refresh()` takes it only where it went to 1С no
 *   earlier than the call (or is another explicit refresh's); one that went
 *   before is waited out, and a new load follows (#384).
 * - **No call waits for a refresh.** A schema is a snapshot: a new one
 *   replaces the old when it is ready, and until then `get` and `peek` answer
 *   with the old. Only the very first load of a base is waited for.
 * - **Freshness by age** (`ttl`, default 24 h): past it `get` answers with the
 *   schema in memory at once and loads a new one in the background — not
 *   sooner than `refreshWindow` after the last attempt; a failed background
 *   load leaves the old schema and tells `onEvent`.
 * - **A store** (`store`) is read before 1С on a base's first load and when
 *   the schema in memory is stale, and written after each load from 1С.
 *   `refresh()` goes to 1С.
 * - **The password is no part of the key.** A load runs with the password of
 *   the call that started it; a call with another password does not join it,
 *   nor is it answered with that load's error. A schema in memory is handed
 *   to any caller of its root and user name without asking 1С: the password
 *   is checked by the client's first request, not here.
 *
 * The index holds no data shape; a client applies its own
 * (`clientOptionsFromConnection` carries the connection's `shape`), so
 * clients of one base with different shapes share one schema.
 *
 * @example
 * ```ts
 * const schemas = new SchemaSource({ store: myStore })
 * const { index, fingerprint } = await schemas.get(conn)
 * const client = await createClient(conn, { schemaSource: schemas })
 * ```
 *
 * @public
 */
export class SchemaSource {
  readonly #entries = new Map<string, Entry>()
  /**
   * Counts the loads that went to 1С, each its own tick — what tells an
   * explicit `refresh()` a load that went before it was called from one that
   * went after (a count, not a clock: two in one millisecond stay apart).
   */
  #tick = 0
  /** Each key's last store write, settled or not: a write starts after the one before it ends. */
  readonly #writes = new Map<string, Promise<void>>()
  readonly #ttl: number
  readonly #refreshWindow: number
  readonly #store: SchemaStore | undefined
  readonly #timeout: number | undefined
  readonly #retry: RetryPolicy | false | undefined
  readonly #fetch: FetchLike | undefined
  readonly #onEvent: SchemaSourceOptions['onEvent']

  constructor(opts: SchemaSourceOptions = {}) {
    if (opts === null || typeof opts !== 'object') {
      throw new InvalidArgumentError('SchemaSource options must be an object', { argument: 'opts', received: opts })
    }
    const { ttl, refreshWindow, store, timeout, retry, fetch, onEvent } = opts
    if (ttl !== undefined && (typeof ttl !== 'number' || Number.isNaN(ttl) || ttl < 0)) {
      throw new InvalidArgumentError('ttl must be a non-negative number of ms, or Infinity', {
        argument: 'ttl',
        received: ttl,
      })
    }
    if (
      refreshWindow !== undefined &&
      (typeof refreshWindow !== 'number' || !Number.isFinite(refreshWindow) || refreshWindow < 0)
    ) {
      throw new InvalidArgumentError('refreshWindow must be a finite non-negative number of ms', {
        argument: 'refreshWindow',
        received: refreshWindow,
      })
    }
    if (store !== undefined && (store === null || typeof store.get !== 'function' || typeof store.set !== 'function')) {
      throw new InvalidArgumentError('store must have get(key) and set(key, value)', { argument: 'store' })
    }
    if (onEvent !== undefined && typeof onEvent !== 'function') {
      throw new InvalidArgumentError('onEvent must be a function', { argument: 'onEvent', received: onEvent })
    }
    assertTimeout(timeout, 'timeout')
    assertRetryPolicy(retry, 'retry')
    assertFetch(fetch, 'fetch')
    this.#ttl = ttl ?? DEFAULT_TTL
    this.#refreshWindow = refreshWindow ?? DEFAULT_REFRESH_WINDOW
    this.#store = store
    this.#timeout = timeout
    this.#retry = retry
    this.#fetch = fetch
    this.#onEvent = onEvent
  }

  /**
   * {@link SchemaSourceOptions.ttl} as this source applies it — past it a
   * schema is stale, and a client of the source starts a background load
   * (as `get` does) at its next call.
   */
  get ttl(): number {
    return this.#ttl
  }

  /** {@link SchemaSourceOptions.refreshWindow} as this source applies it. */
  get refreshWindow(): number {
    return this.#refreshWindow
  }

  /**
   * The base's schema: from memory; on the first call for a base from the
   * store (not older than `ttl`), else downloaded. Past `ttl` the schema in
   * memory comes back at once and a background load starts (see the class).
   * The connection is checked as `validateConnection` checks it, an empty
   * password allowed and `serverTimezone` not needed.
   */
  async get(conn: Connection, opts: SchemaGetOptions = {}): Promise<Schema> {
    const { signal, fetch } = callOptions(opts)
    const pinned = checked(conn)
    const key = schemaKey(pinned)
    const password = pinned.auth.password
    for (;;) {
      const entry = this.#entry(key)
      const current = entry.schema
      if (current !== undefined) {
        if (this.#stale(current) && entry.loading === undefined && !this.#withinWindow(entry, password)) {
          this.#load(key, entry, pinned, 'expired', fetch).catch(() => {
            // Told to onEvent as `load-failed`; the schema in memory stays.
          })
        }
        return current
      }
      const loading = entry.loading
      if (loading === undefined) return settleWithin(this.#load(key, entry, pinned, 'initial', fetch), signal)
      if (loading.password === password) return settleWithin(loading.promise, signal)
      // Another password's load: its outcome is not this call's — wait it out, then look again.
      await settleWithin(
        loading.promise.catch(() => undefined),
        signal,
      )
    }
  }

  /**
   * Load the base's schema from 1С again and answer with the new one once it
   * is in memory. An explicit refresh (`ifOlderThan` 0, the default) joins a
   * load from 1С under way with the same password only where it went to 1С no
   * earlier than this call, or is another explicit refresh's: one that went
   * before — a background load past `ttl`, another call's `get` — may answer
   * with the schema from before the base changed, so it is waited out and a
   * new load starts. With `ifOlderThan`, it joins any load from 1С under way,
   * and loads only where the last attempt ended at least that long ago (see
   * {@link SchemaRefreshOptions.ifOlderThan}); pass `refreshWindow` for a
   * refresh not asked for by a person.
   */
  async refresh(conn: Connection, opts: SchemaRefreshOptions = {}): Promise<Schema> {
    // Read first, once: an option read after the signal's check could abort it unseen.
    const given = opts === null || typeof opts !== 'object' ? undefined : opts.ifOlderThan
    const ifOlderThan = given === undefined ? 0 : given
    if (typeof ifOlderThan !== 'number' || Number.isNaN(ifOlderThan) || ifOlderThan < 0) {
      throw new InvalidArgumentError('ifOlderThan must be a non-negative number of ms', {
        argument: 'ifOlderThan',
        received: ifOlderThan,
      })
    }
    const { signal, fetch } = callOptions(opts)
    const pinned = checked(conn)
    const key = schemaKey(pinned)
    const password = pinned.auth.password
    const explicit = ifOlderThan === 0 && !(opts !== null && typeof opts === 'object' && SELF_HEALING.has(opts))
    // The loads that went to 1С so far: an explicit refresh takes none of them but another explicit one's (#384).
    const since = this.#tick
    // A load not yet gone (`wentAt` 0, registered this tick) sends its request after this call: it is in time.
    const answers = (load: Load): boolean =>
      load.from1c &&
      load.password === password &&
      (!explicit || load.explicit || load.wentAt === 0 || load.wentAt > since)
    for (;;) {
      const entry = this.#entry(key)
      const loading = entry.loading
      if (loading !== undefined) {
        if (answers(loading)) return settleWithin(loading.promise, signal)
        // A load that may answer from the store, runs with another password, or — for an explicit refresh — went to
        // 1С before it was called: not the refresh asked for.
        await settleWithin(
          loading.promise.catch(() => undefined),
          signal,
        )
        // It went to 1С after all, with this password and in time: it is the refresh asked for, done.
        if (answers(loading)) return loading.promise
        // Aborted while it waited: no new load for a call that has ended.
        signal?.throwIfAborted()
        continue
      }
      if (ifOlderThan > 0 && entry.attemptEndedAt !== undefined && Date.now() - entry.attemptEndedAt < ifOlderThan) {
        const failed = entry.attemptError
        if (failed !== undefined && failed.password === password) throw failed.error
        if (failed === undefined && entry.schema !== undefined) return entry.schema
      }
      return settleWithin(this.#load(key, entry, pinned, 'refresh', fetch, explicit), signal)
    }
  }

  /** The base's schema in memory, or `undefined` — nothing is loaded. */
  peek(conn: Pick<Connection, 'baseUrl' | 'auth'>): Schema | undefined {
    return this.#entries.get(schemaKey(conn))?.schema
  }

  /**
   * Forget the base's schema in memory; the store keeps its copy. A load
   * under way still answers its callers, and leaves nothing here: the next
   * `get` loads anew.
   */
  delete(conn: Pick<Connection, 'baseUrl' | 'auth'>): void {
    this.#entries.delete(schemaKey(conn))
  }

  #entry(key: string): Entry {
    let entry = this.#entries.get(key)
    if (entry === undefined) {
      entry = {}
      this.#entries.set(key, entry)
    }
    return entry
  }

  #stale(schema: Schema): boolean {
    return Date.now() - schema.loadedAt >= this.#ttl
  }

  /** The last attempt ended within `refreshWindow` — one that failed with another password holds no caller of this one. */
  #withinWindow(entry: Entry, password: string): boolean {
    if (entry.attemptError !== undefined && entry.attemptError.password !== password) return false
    return entry.attemptEndedAt !== undefined && Date.now() - entry.attemptEndedAt < this.#refreshWindow
  }

  /**
   * Forget the bases with no schema whose last failed attempt is past `refreshWindow`: their entry only held
   * that failure for the window, and one per mistyped root or user would otherwise only grow.
   */
  #prune(): void {
    const now = Date.now()
    for (const [key, entry] of this.#entries) {
      if (
        entry.schema === undefined &&
        entry.loading === undefined &&
        (entry.attemptEndedAt === undefined || now - entry.attemptEndedAt >= this.#refreshWindow)
      ) {
        this.#entries.delete(key)
      }
    }
  }

  #load(
    key: string,
    entry: Entry,
    conn: Connection,
    reason: SchemaLoadReason,
    fetch: FetchLike | undefined,
    explicit = false,
  ): Promise<Schema> {
    // A load that will not ask the store goes to 1С from the start — a `refresh()` may join it at once.
    const from1c = reason === 'refresh' || this.#store === undefined
    const load: Load = {
      promise: undefined as unknown as Promise<Schema>,
      password: conn.auth.password,
      from1c,
      wentAt: 0,
      explicit,
    }
    load.promise = (async (): Promise<Schema> => {
      // Past the caller's turn first: the load is registered before any store or observer code runs, so one
      // that calls back into this source joins it instead of starting another.
      await Promise.resolve()
      if (reason !== 'refresh') {
        const stored = await this.#readStore(key, entry.schema)
        if (stored !== undefined) {
          entry.schema = stored
          // A fresher schema is in memory: a failure before it is no answer to a refresh within the window.
          entry.attemptError = undefined
          this.#emit({ type: 'loaded', key, reason, from: 'store', schema: stored })
          return stored
        }
      }
      load.from1c = true
      // Its request leaves now: an explicit refresh called from here on takes it no more.
      load.wentAt = ++this.#tick
      let schema: Schema
      try {
        const effectiveFetch = fetch ?? this.#fetch
        const index = await fetchMetadataIndex(conn, {
          ...(this.#timeout !== undefined ? { timeout: this.#timeout } : {}),
          ...(this.#retry !== undefined ? { retry: this.#retry } : {}),
          ...(effectiveFetch !== undefined ? { fetch: effectiveFetch } : {}),
        })
        schema = snapshot(key, index, Date.now())
      } catch (error) {
        entry.attemptEndedAt = Date.now()
        entry.attemptError = { error, password: load.password }
        this.#emit({ type: 'load-failed', key, reason, error })
        throw error
      }
      entry.attemptEndedAt = Date.now()
      entry.attemptError = undefined
      entry.schema = schema
      this.#emit({ type: 'loaded', key, reason, from: '1c', schema })
      await this.#writeStore(key, schema)
      return schema
    })()
    entry.loading = load
    // `finally` on a branch of its own: a rejection is the callers' to handle, not this one's.
    load.promise
      .finally(() => {
        if (entry.loading === load) entry.loading = undefined
        this.#prune()
      })
      .catch(() => {})
    return load.promise
  }

  /** A stored schema fresher than `current` and within `ttl`, or `undefined`. */
  async #readStore(key: string, current: Schema | undefined): Promise<Schema | undefined> {
    const store = this.#store
    if (store === undefined) return undefined
    let text: string | undefined
    try {
      text = await withinStoreTimeout(() => store.get(key), 'get')
    } catch (error) {
      this.#emit({ type: 'store-error', key, operation: 'get', error })
      return undefined
    }
    if (text === undefined || text === null) return undefined
    try {
      const value: unknown = JSON.parse(text)
      const v = value as Record<string, unknown> | null
      if (
        v === null ||
        typeof v !== 'object' ||
        v.format !== STORE_FORMAT_VERSION ||
        v.indexFormat !== INDEX_FORMAT_VERSION ||
        v.key !== key
      ) {
        return undefined
      }
      const loadedAt = v.loadedAt
      if (typeof loadedAt !== 'number' || !Number.isFinite(loadedAt)) {
        throw new TypeError('loadedAt is not a number')
      }
      // A time ahead of this clock — another host's fast clock, a broken value — would keep the schema fresh
      // for as long as it is ahead: a miss.
      const age = Date.now() - loadedAt
      if (age < 0 || age >= this.#ttl) return undefined
      if (current !== undefined && loadedAt <= current.loadedAt) return undefined
      // Validated last: it walks the whole index, and only a value about to be used is worth it.
      return snapshot(key, parseMetadataIndex(v.index, `schema store ${key}`), loadedAt)
    } catch (error) {
      this.#emit({ type: 'store-error', key, operation: 'get', error })
      return undefined
    }
  }

  async #writeStore(key: string, schema: Schema): Promise<void> {
    const store = this.#store
    if (store === undefined) return
    try {
      const value = JSON.stringify({
        format: STORE_FORMAT_VERSION,
        indexFormat: INDEX_FORMAT_VERSION,
        key,
        loadedAt: schema.loadedAt,
        index: schema.index,
      })
      // In order per key: a write that outlives its bound is still waited for by the next one, so an older
      // schema never lands over a newer one this source wrote. The load waits for its own write within the bound.
      const previous = this.#writes.get(key) ?? Promise.resolve()
      const write = previous.then(() => store.set(key, value))
      const tail = write.catch(() => {})
      this.#writes.set(key, tail)
      void tail.then(() => {
        if (this.#writes.get(key) === tail) this.#writes.delete(key)
      })
      await withinStoreTimeout(() => write, 'set')
    } catch (error) {
      this.#emit({ type: 'store-error', key, operation: 'set', error })
    }
  }

  #emit(event: SchemaEvent): void {
    try {
      const result = this.#onEvent?.(event)
      // An async observer's rejection is dropped like a sync one's throw — unhandled, it could end the process.
      if (result !== undefined && result !== null && typeof (result as Promise<void>).then === 'function') {
        ;(result as Promise<void>).then(undefined, () => {})
      }
    } catch {
      // An observer's exception never breaks a load.
    }
  }
}

/** The call options of `get` / `refresh`, checked before anything starts. */
function callOptions(opts: SchemaGetOptions): { signal: AbortSignal | undefined; fetch: FetchLike | undefined } {
  if (opts === null || typeof opts !== 'object') {
    throw new InvalidArgumentError('options must be an object', { argument: 'opts', received: opts })
  }
  const { signal, fetch } = opts
  assertSignal(signal, 'signal')
  assertFetch(fetch, 'fetch')
  signal?.throwIfAborted()
  return { signal, fetch }
}

/** A store call, failed past {@link STORE_TIMEOUT} — a hung store reads as a failed one, never as a hung load. */
async function withinStoreTimeout<T>(call: () => Promise<T>, operation: 'get' | 'set'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`store.${operation} took over ${STORE_TIMEOUT} ms`)), STORE_TIMEOUT)
  })
  try {
    return await Promise.race([Promise.resolve().then(call), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The source `createClient` takes where none is given — one per process.
 * It holds the schema of every base (root and user) it loaded until
 * `delete()`: a process that walks through many bases or users calls it for
 * those it is done with, or uses a source of its own.
 *
 * @public
 */
export const defaultSchemaSource: SchemaSource = new SchemaSource()

/** One reading of the connection, checked: the values checked are the values used. */
function checked(conn: Connection): Connection {
  const pinned = pinConnection(conn)
  assertConnection(pinned, { allowEmptyPassword: true, checkTimezone: false })
  return pinned
}

function snapshot(key: string, index: MetadataIndex, loadedAt: number): Schema {
  deepFreeze(index)
  // For a name a request carries that the schema lacks: the error says when the schema was loaded.
  noteSchemaLoadedAt(index, loadedAt)
  return Object.freeze({
    key,
    index,
    loadedAt,
    get fingerprint(): SchemaFingerprint {
      return schemaFingerprint(index)
    },
  })
}

/** Freeze an object and everything it holds — an index shared by every client of a schema. */
function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  Object.freeze(value)
  for (const v of Object.values(value)) deepFreeze(v)
}
