import { assertRetryPolicy, assertTimeout, type RetryPolicy } from '../client/options.js'
import { assertConnection, type Connection, pinConnection } from '../connection.js'
import { InvalidArgumentError } from '../errors.js'
import { parseMetadataIndex } from '../parse-metadata-index.js'
import type { MetadataIndex } from '../validate.js'
import { fetchMetadataIndex } from './fetch.js'
import { INDEX_FORMAT_VERSION, type SchemaFingerprint, schemaFingerprint } from './fingerprint.js'
import { schemaKey } from './key.js'

/** Default {@link SchemaSourceOptions.ttl}: 24 h. */
const DEFAULT_TTL = 86_400_000
/** Default {@link SchemaSourceOptions.refreshWindow}: 60 s. */
const DEFAULT_REFRESH_WINDOW = 60_000
/** The version of what a {@link SchemaStore} value holds — beside `INDEX_FORMAT_VERSION`. */
const STORE_FORMAT_VERSION = 1

/**
 * Where a {@link SchemaSource} keeps schemas outside the process — a file, a
 * database, a cache server; connect your own. The value is JSON text the
 * source writes and reads itself: the format version, the key, when the
 * schema was loaded from 1С, the index. A value of another format version, of
 * another key or older than the source's `ttl` reads as a miss.
 *
 * A `get` that throws or rejects reads as a miss, a `set` that does leaves
 * the load it follows intact; both reach `onEvent` as `store-error`. Keys
 * carry the service root and the user name (no password): hash them where
 * the store's own keys should not show them.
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
  /** Told what the source does; an exception it throws is dropped. */
  onEvent?: (event: SchemaEvent) => void
}

/** Options of {@link SchemaSource.get}. */
export interface SchemaGetOptions {
  /** Stops this call's wait, not a load other calls wait for too. Already aborted — nothing starts. */
  signal?: AbortSignal
}

/** Options of {@link SchemaSource.refresh}. */
export interface SchemaRefreshOptions extends SchemaGetOptions {
  /**
   * Load only where the last attempt ended at least this long ago (ms);
   * default `0` — always load. Within it, the schema in memory comes back as
   * it is — or, where that attempt failed, its error is thrown again, with no
   * request.
   */
  ifOlderThan?: number
}

interface Entry {
  schema?: Schema
  loading?: Promise<Schema> | undefined
  /** When the last load attempt ended (epoch ms), and its error where it failed. */
  attemptEndedAt?: number
  attemptError?: { error: unknown } | undefined
}

/**
 * The schemas of 1С bases, kept in memory per service root and user name,
 * loaded from `$metadata` when needed.
 *
 * - **One load at a time.** Every call wanting a base's schema while it loads
 *   — `get`, a background load, `refresh` — waits for that one download.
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
 *
 * The index is built with the default data shape; a client applies its own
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
  readonly #ttl: number
  readonly #refreshWindow: number
  readonly #store: SchemaStore | undefined
  readonly #timeout: number | undefined
  readonly #retry: RetryPolicy | false | undefined
  readonly #onEvent: ((event: SchemaEvent) => void) | undefined

  constructor(opts: SchemaSourceOptions = {}) {
    if (opts === null || typeof opts !== 'object') {
      throw new InvalidArgumentError('SchemaSource options must be an object', { argument: 'opts', received: opts })
    }
    const { ttl, refreshWindow, store, timeout, retry, onEvent } = opts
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
    this.#ttl = ttl ?? DEFAULT_TTL
    this.#refreshWindow = refreshWindow ?? DEFAULT_REFRESH_WINDOW
    this.#store = store
    this.#timeout = timeout
    this.#retry = retry
    this.#onEvent = onEvent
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
    const { signal } = opts
    assertSignal(signal)
    signal?.throwIfAborted()
    const pinned = checked(conn)
    const key = schemaKey(pinned)
    const entry = this.#entry(key)
    const current = entry.schema
    if (current !== undefined) {
      if (Date.now() - current.loadedAt >= this.#ttl && entry.loading === undefined && !this.#withinWindow(entry)) {
        this.#load(key, entry, pinned, 'expired').catch(() => {
          // Told to onEvent as `load-failed`; the schema in memory stays.
        })
      }
      return current
    }
    return wait(entry.loading ?? this.#load(key, entry, pinned, 'initial'), signal)
  }

  /**
   * Load the base's schema from 1С again — joining a load already under way —
   * and answer with the new one once it is in memory. With `ifOlderThan`, it
   * loads only where the last attempt ended at least that long ago (see
   * {@link SchemaRefreshOptions.ifOlderThan}); pass `refreshWindow` for a
   * refresh not asked for by a person.
   */
  async refresh(conn: Connection, opts: SchemaRefreshOptions = {}): Promise<Schema> {
    const { signal, ifOlderThan = 0 } = opts
    assertSignal(signal)
    signal?.throwIfAborted()
    if (typeof ifOlderThan !== 'number' || Number.isNaN(ifOlderThan) || ifOlderThan < 0) {
      throw new InvalidArgumentError('ifOlderThan must be a non-negative number of ms', {
        argument: 'ifOlderThan',
        received: ifOlderThan,
      })
    }
    const pinned = checked(conn)
    const key = schemaKey(pinned)
    const entry = this.#entry(key)
    if (entry.loading !== undefined) return wait(entry.loading, signal)
    if (ifOlderThan > 0 && entry.attemptEndedAt !== undefined && Date.now() - entry.attemptEndedAt < ifOlderThan) {
      if (entry.attemptError !== undefined) throw entry.attemptError.error
      if (entry.schema !== undefined) return entry.schema
    }
    return wait(this.#load(key, entry, pinned, 'refresh'), signal)
  }

  /** The base's schema in memory, or `undefined` — nothing is loaded. */
  peek(conn: Pick<Connection, 'baseUrl' | 'auth'>): Schema | undefined {
    return this.#entries.get(schemaKey(conn))?.schema
  }

  /** Forget the base's schema in memory; the store keeps its copy. A load under way still answers its callers. */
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

  #withinWindow(entry: Entry): boolean {
    return entry.attemptEndedAt !== undefined && Date.now() - entry.attemptEndedAt < this.#refreshWindow
  }

  #load(key: string, entry: Entry, conn: Connection, reason: SchemaLoadReason): Promise<Schema> {
    const loading = (async (): Promise<Schema> => {
      if (reason !== 'refresh') {
        const stored = await this.#readStore(key, entry.schema)
        if (stored !== undefined) {
          entry.schema = stored
          this.#emit({ type: 'loaded', key, reason, from: 'store', schema: stored })
          return stored
        }
      }
      let schema: Schema
      try {
        // The default shape: a connection's `shape` is the client's to apply, and no part of the key.
        const withoutShape: Connection = { baseUrl: conn.baseUrl, auth: conn.auth, serverTimezone: conn.serverTimezone }
        const index = await fetchMetadataIndex(withoutShape, {
          ...(this.#timeout !== undefined ? { timeout: this.#timeout } : {}),
          ...(this.#retry !== undefined ? { retry: this.#retry } : {}),
        })
        schema = snapshot(key, index, Date.now())
      } catch (error) {
        entry.attemptEndedAt = Date.now()
        entry.attemptError = { error }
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
    entry.loading = loading
    // `finally` on a branch of its own: a rejection is the callers' to handle, not this one's.
    loading
      .finally(() => {
        if (entry.loading === loading) entry.loading = undefined
      })
      .catch(() => {})
    return loading
  }

  /** A stored schema fresher than `current` and within `ttl`, or `undefined`. */
  async #readStore(key: string, current: Schema | undefined): Promise<Schema | undefined> {
    const store = this.#store
    if (store === undefined) return undefined
    let text: string | undefined
    try {
      text = await store.get(key)
    } catch (error) {
      this.#emit({ type: 'store-error', key, operation: 'get', error })
      return undefined
    }
    if (text === undefined || text === null) return undefined
    let stored: Schema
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
      stored = snapshot(key, parseMetadataIndex(v.index, `schema store ${key}`), loadedAt)
    } catch (error) {
      this.#emit({ type: 'store-error', key, operation: 'get', error })
      return undefined
    }
    if (Date.now() - stored.loadedAt >= this.#ttl) return undefined
    if (current !== undefined && stored.loadedAt <= current.loadedAt) return undefined
    return stored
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
      await store.set(key, value)
    } catch (error) {
      this.#emit({ type: 'store-error', key, operation: 'set', error })
    }
  }

  #emit(event: SchemaEvent): void {
    try {
      this.#onEvent?.(event)
    } catch {
      // An observer's exception never breaks a load.
    }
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

/** An `AbortSignal` or none — anything else refused before anything starts. */
export function assertSignal(signal: unknown, argument = 'signal'): asserts signal is AbortSignal | undefined {
  if (signal === undefined || signal instanceof AbortSignal) return
  throw new InvalidArgumentError(`${argument} must be an AbortSignal`, { argument, received: signal })
}

/** One reading of the connection, checked: the values checked are the values used. */
function checked(conn: Connection): Connection {
  const pinned = pinConnection(conn)
  assertConnection(pinned, { allowEmptyPassword: true, checkTimezone: false })
  return pinned
}

function snapshot(key: string, index: MetadataIndex, loadedAt: number): Schema {
  return Object.freeze({
    key,
    index,
    loadedAt,
    get fingerprint(): SchemaFingerprint {
      return schemaFingerprint(index)
    },
  })
}

/** `promise`, or the signal's reason as soon as it aborts — the promise itself goes on. */
function wait<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}
