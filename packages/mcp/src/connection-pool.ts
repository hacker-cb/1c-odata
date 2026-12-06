import {
  type Connection,
  createClient,
  type DataShape,
  InvalidArgumentError,
  type ODataV3Client,
  type Schema,
  SchemaSource,
  type SchemaSourceOptions,
  validateConnection,
} from '@1c-odata/client'
import { schemaKey } from '@1c-odata/client/internal'
import { connectionLabel, type StoredConnection } from './config.js'
import type { ConnectionSource } from './connection-source.js'
import { DEFAULT_METADATA_TIMEOUT_MS } from './constants.js'
import type { SecretSource } from './secret-store.js'

/**
 * A fully-resolved connection: a ready client, bound to the pool's
 * {@link SchemaSource}. Its schema is `client.schema` — the source's snapshot
 * as of the read: a refresh reaches it without a new entry.
 */
export interface PoolEntry {
  name: string
  connection: Connection
  /** Client of the connection, reading by the source's current schema (date/Int64/ValueStorage handling). */
  client: ODataV3Client
}

export interface ConnectionSummary {
  name: string
  /** Human-readable display label; the connection `name` when none was set. */
  label: string
  baseUrl: string
  login: string
  serverTimezone: string
  /** Where the password resolves from — never the password itself. */
  passwordSource: SecretSource
  /**
   * `'agent'` where an agent added the connection (`add_connection`): its
   * password never comes from `ONEC_<NAME>_PASSWORD`, set or not.
   */
  addedBy?: 'agent'
  /** Whether a client of the connection as it now stands is ready in memory — its schema loaded. */
  loaded: boolean
}

/**
 * The read-facing slice of {@link ConnectionPool} that the tool registrators
 * depend on. A per-session scoping wrapper in a multi-tenant host implements
 * this same interface to gate access to a subset of bases without re-fetching
 * `$metadata`, so registrators take a `ReadPool` rather than the concrete pool.
 *
 * @internal Not part of the semver-stable surface — see STABILITY.md.
 */
export interface ReadPool {
  get(name: string): Promise<PoolEntry>
  list(): Promise<ConnectionSummary[]>
  /** Load the connection's schema from 1С again; the entry's client reads by it from its next call. */
  refresh(name: string): Promise<PoolEntry>
}

/**
 * The data shape every connection of the server reads with, under its own
 * stored `shape`: `Edm.Int64` as the wire's decimal string. The client's
 * default (`'number'`) rounds a value past 2^53 — two keys
 * `9007199254740992` and `…993` would read as one — and `bigint` has no JSON
 * form, while a tool's answer is JSON: a string is the one exact form an
 * agent receives (#316).
 */
const MCP_DEFAULT_SHAPE: Readonly<DataShape> = Object.freeze({ int64Mode: 'string' })

/**
 * Every key of {@link DataShape}, read by name in {@link connectionOf}: a key
 * the client adds to `DataShape` fails to compile here until it is listed.
 */
const SHAPE_KEYS = Object.keys({ int64Mode: true, decimalMode: true } satisfies Record<keyof DataShape, true>) as Array<
  keyof DataShape
>

export interface ConnectionPoolOptions {
  /**
   * The options of the {@link SchemaSource} the pool makes for its clients —
   * a `store` to keep schemas between runs, `ttl`, `onEvent`, … — the
   * `$metadata` download `timeout` {@link DEFAULT_METADATA_TIMEOUT_MS} where
   * none is given. Its `fetch` (default `globalThis.fetch`, read at each
   * request) is called with {@link ConnectionPool.abortDownloads}' signal
   * joined to the request's.
   */
  schemas?: SchemaSourceOptions
}

type FetchLike = NonNullable<SchemaSourceOptions['fetch']>

/**
 * The {@link Connection} a stored descriptor and its password make — the one
 * place deciding what of a descriptor reaches the client, so the cache key
 * below follows it. `label` is cosmetic and `addedBy` only decides which
 * password is read: neither is in it.
 *
 * Its `shape` is {@link MCP_DEFAULT_SHAPE} under the stored one, key by key:
 * a stored `int64Mode` wins, a stored shape without one still reads
 * `Edm.Int64` as `'string'`.
 */
function connectionOf(stored: StoredConnection, password: string): Connection {
  // `shape` is JSON from config.json: a hand-written `null` (or any non-object) is no shape, and a key
  // set to `null` is no key — it would override the default here, then read as the client's 'number'.
  // Each key is read by name, so a source's shape built with getters or on a prototype counts too.
  const own: DataShape = typeof stored.shape === 'object' && stored.shape !== null ? stored.shape : {}
  const shape: DataShape = { ...MCP_DEFAULT_SHAPE }
  for (const key of SHAPE_KEYS) {
    const value = own[key]
    if (value !== null && value !== undefined) Object.assign(shape, { [key]: value })
  }
  return {
    baseUrl: stored.baseUrl,
    auth: { username: stored.login, password },
    serverTimezone: stored.serverTimezone,
    shape,
  }
}

/**
 * What of `stored` a cached entry was built from, serialized: its
 * {@link connectionOf} without the password, `shape` keys sorted so a
 * reordered but equal shape reads as unchanged.
 */
function descriptorKey(stored: StoredConnection): string {
  const { baseUrl, auth, serverTimezone, shape = {} } = connectionOf(stored, '')
  const sortedShape = Object.fromEntries(Object.entries(shape).sort(([a], [b]) => a.localeCompare(b)))
  return JSON.stringify([baseUrl, auth.username, serverTimezone, sortedShape])
}

/** Why an entry is built: a first or changed connection, or a `refresh` — its schema loaded from 1С. */
type BuildMode = 'get' | 'refresh'

/** A cache slot: the entry (built or building) and what it was built from. */
interface CacheSlot {
  entry: Promise<PoolEntry>
  /** {@link descriptorKey} of the descriptor it was built from. */
  descriptor: string
  /** The password it was built with — held as the client holds it: never logged, listed or put in an error. */
  password: string
}

/**
 * How many times one {@link ConnectionPool.get} reads its source while other
 * calls keep replacing or dropping the slot under it. Past that it answers
 * from its last read and leaves the cache to the calls that moved it.
 */
const MAX_SOURCE_READS = 3

/**
 * Lazily resolves connections into ready clients. The schemas are a
 * {@link SchemaSource}'s — keyed by service root and user name, kept in
 * memory (and, given a store, between runs), one download shared by every
 * call waiting on it, refreshed past its `ttl` in the background. A client is
 * bound to the source (`createClient`): a refresh reaches it at its next call,
 * and a change of the connection's `shape` or password builds a new client
 * on the schema in memory, with no download.
 *
 * Where connections and secrets come from is abstracted behind a
 * {@link ConnectionSource}: the local stdio server injects a
 * {@link FileConnectionSource} (config.json + keychain), a multi-tenant host a
 * DB-backed one. The cache is keyed on the connection name and is process-global
 * for the pool's lifetime, so it can be shared across sessions.
 *
 * Every {@link get} re-reads the connection from its source and checks it
 * against what the cached entry was built from (#274): another process — the
 * CLI `remove` / `add --force`, or another MCP server on the same config — may
 * have changed or removed it since. A changed descriptor or password rebuilds
 * the entry; a removed connection drops it and fails as an unknown one would.
 * A password the source no longer answers for keeps an entry whose descriptor
 * is unchanged: a keychain that is locked or briefly unreachable reads as no
 * password, and must not break a connection that works. The price: a password
 * another process deleted while the descriptor stands keeps working here until
 * the entry is rebuilt (a descriptor change, {@link forget}, a restart).
 */
export class ConnectionPool implements ReadPool {
  private readonly source: ConnectionSource
  /** The schemas of every connection — the pool's own source, its downloads abortable (#233). */
  readonly schemas: SchemaSource
  private readonly cache = new Map<string, CacheSlot>()
  /** The signal of the `$metadata` downloads started since the last {@link abortDownloads}. */
  private downloads = new AbortController()
  /** The builds still in flight — what {@link abortDownloads} drops from the cache. */
  private readonly building = new Set<Promise<PoolEntry>>()
  /** The schema keys the pool's clients were built for, with a connection to forget each by. */
  private readonly schemaKeys = new Map<string, Pick<Connection, 'baseUrl' | 'auth'>>()
  /** The `fetch` the downloads go through — `ConnectionPoolOptions.schemas.fetch`, else `globalThis.fetch`. */
  private readonly fetch: FetchLike | undefined

  constructor(source: ConnectionSource, opts: ConnectionPoolOptions = {}) {
    this.source = source
    const { fetch, ...rest } = opts.schemas ?? {}
    this.fetch = fetch
    // A load the pool's clients start — past `ttl`, for a reply that departs from the schema — under the
    // signal of the moment of each attempt; the pool's own loads name theirs ({@link loadFetch}).
    this.schemas = new SchemaSource({
      timeout: DEFAULT_METADATA_TIMEOUT_MS,
      ...rest,
      fetch: (url, init) => this.download(url, init, this.downloads.signal),
    })
  }

  /**
   * The `fetch` of a load the pool starts under `signal` — every attempt of
   * it, the one after a store miss or a pause between retries included, ends
   * once {@link abortDownloads} aborts that signal.
   */
  private loadFetch(signal: AbortSignal): FetchLike {
    return (url, init) => this.download(url, init, signal)
  }

  /**
   * The schema of `connection` — one not saved yet: `verifyConnectivity`
   * checking it before an add or a credential change (#386). From the source
   * (memory, store), or downloaded through the pool's `fetch` — a download
   * `signal` (the call's cancel, #236) or {@link abortDownloads} ends. A read
   * of another connection that joined that download and sees it end so loads
   * once more, as for {@link abortDownloads}. The schema is released as the
   * pool's own are: once no configured connection of its root and login is
   * left ({@link forget}, {@link list}).
   */
  async loadSchema(connection: Connection, signal?: AbortSignal): Promise<Schema> {
    // Kept before the wait: a call cancelled while the source still writes its store leaves a schema in memory
    // that only a key here lets the pool release.
    this.schemaKeys.set(schemaKey(connection), {
      baseUrl: connection.baseUrl,
      auth: { username: connection.auth.username, password: '' },
    })
    const ended = signal === undefined ? undefined : endedAsAbort(signal)
    const load = () => {
      const downloads = this.downloads.signal
      return this.schemas.get(connection, {
        ...(signal !== undefined ? { signal } : {}),
        fetch: this.loadFetch(ended === undefined ? downloads : AbortSignal.any([ended.signal, downloads])),
      })
    }
    try {
      return await load()
    } catch (err) {
      // A download this call joined, ended by another check's cancel or abortDownloads — not this call's: once more.
      if (signal?.aborted === true || !(err instanceof Error && err.name === 'AbortError')) throw err
      return await load()
    } finally {
      ended?.dispose()
    }
  }

  /** A `$metadata` request, ended by `signal` too. */
  private download(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    if (signal.aborted) return Promise.reject(signal.reason)
    const own = init.signal
    return (this.fetch ?? globalThis.fetch)(url, {
      ...init,
      signal: own === null || own === undefined ? signal : AbortSignal.any([own, signal]),
    })
  }

  /**
   * Configured connections (no secrets), each annotated with its password
   * source. `loaded` holds where the cached entry is what {@link get} would
   * answer with now. The entries of connections the source no longer lists —
   * removed by another process — are dropped here.
   */
  async list(): Promise<ConnectionSummary[]> {
    const bases = await this.source.listBases()
    const listed = new Set(bases.map((c) => c.name))
    for (const name of this.cache.keys()) if (!listed.has(name)) this.cache.delete(name)
    this.releaseSchemas(bases)
    // Sort here (not in the source) so every source yields a stable ordering.
    // Each password source may hit the keychain/DB independently — fan out.
    const summaries = await Promise.all(
      bases.map(async (c) => ({
        name: c.name,
        label: connectionLabel(c.name, c),
        baseUrl: c.baseUrl,
        login: c.login,
        serverTimezone: c.serverTimezone,
        passwordSource: await this.source.secretSource(c.name, c),
        ...(c.addedBy === 'agent' ? { addedBy: c.addedBy } : {}),
        loaded: await this.isCurrent(c.name, c),
      })),
    )
    return summaries.sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * Whether `name`'s cached entry was built from `stored` and the password the
   * source now gives it — `false` where that password cannot be read: a listing
   * never fails on one connection's secret.
   */
  private async isCurrent(name: string, stored: StoredConnection): Promise<boolean> {
    const slot = this.cache.get(name)
    if (slot === undefined || slot.descriptor !== descriptorKey(stored)) return false
    let secret: string | null
    try {
      secret = await this.source.getSecret(name, stored)
    } catch {
      return false
    }
    return this.cache.get(name) === slot && (secret === null || secret === slot.password)
  }

  /**
   * Resolve a ready entry, fetching + building the schema on first access. The
   * in-flight Promise is cached, so concurrent calls for the same uncached
   * connection share ONE `$metadata` download instead of racing. Each call
   * first re-reads the connection and its password from the source; an entry
   * built from anything else is replaced (see the class doc, #274).
   */
  async get(name: string): Promise<PoolEntry> {
    return this.resolve(name, 'get')
  }

  /**
   * Load `name`'s schema from 1С again and answer with a new entry built on
   * it: the connection and its password read again, a password the source no
   * longer gives failing as `get` fails with none. Clients handed out before
   * read by the new schema from their next call. Never answered from the
   * store, nor by the load of a build of `name` under way — that one is
   * waited out first; a load another connection of the same root and login
   * started is joined, as `SchemaSource.refresh` joins one.
   */
  async refresh(name: string): Promise<PoolEntry> {
    // Taken first: a refresh waiting out a build when abortDownloads runs fails with the rest.
    const signal = this.downloads.signal
    const building = this.cache.get(name)?.entry
    if (building !== undefined && this.building.has(building)) await building.catch(() => undefined)
    signal.throwIfAborted()
    return this.resolve(name, 'refresh', signal)
  }

  /**
   * The entry {@link get} or {@link refresh} answers with. A refresh leaves
   * the cached entry in place until its own is built: a call meanwhile reads
   * by the schema in memory, and a refresh that fails changes nothing.
   */
  private async resolve(name: string, mode: BuildMode, signal = this.downloads.signal): Promise<PoolEntry> {
    // Taken before the source reads: a call still reading when abortDownloads runs fails with the rest.
    const { stored, secret, settled } = await this.readSource(name, signal)

    // From here to the cache write nothing awaits: concurrent calls see one slot.
    if (stored === undefined) {
      // Removed by another process: the schema of its root and login may be one no connection uses now.
      if (settled && this.cache.delete(name)) void this.releaseUnused()
      throw new InvalidArgumentError(`No connection named "${name}"`, { argument: 'connection' })
    }
    const descriptor = descriptorKey(stored)
    const cached = this.cache.get(name)
    if (mode === 'get' && cached?.descriptor === descriptor && (secret === null || cached.password === secret)) {
      return cached.entry
    }
    if (secret === null) {
      if (settled) this.cache.delete(name)
      const hint = this.source.missingSecretHint?.(name, stored)
      throw new InvalidArgumentError(`No password for "${name}".${hint !== undefined ? ` ${hint}` : ''}`, {
        argument: 'connection',
      })
    }

    const pending = this.build(name, connectionOf(stored, secret), signal, mode)
    // The slot kept moving under this call: what it read may be older than what the movers cached.
    if (!settled) return pending
    if (mode === 'refresh') {
      const entry = await pending
      // Unless a call meanwhile cached an entry of another reading: it stands.
      if (this.cache.get(name) === cached)
        this.cache.set(name, { entry: Promise.resolve(entry), descriptor, password: secret })
      return entry
    }
    const slot: CacheSlot = { entry: pending, descriptor, password: secret }
    const replaced = cached !== undefined && cached.descriptor !== descriptor
    this.cache.set(name, slot)
    // Another process changed the connection: the schema of its old root and login may be one no connection uses.
    if (replaced) void this.releaseUnused()
    this.building.add(pending)
    try {
      return await pending
    } catch (err) {
      // Never cache a failed build — let the next call retry.
      if (this.cache.get(name) === slot) this.cache.delete(name)
      throw err
    } finally {
      this.building.delete(pending)
    }
  }

  /**
   * Read `name`'s descriptor and password from the source — again, up to
   * {@link MAX_SOURCE_READS} times, while other calls replace or drop its slot
   * meanwhile. `settled`: the slot stood still through the last read, so the
   * caller may change it.
   */
  private async readSource(
    name: string,
    signal: AbortSignal,
  ): Promise<{ stored: StoredConnection | undefined; secret: string | null; settled: boolean }> {
    for (let reads = 1; ; reads++) {
      const seen = this.cache.get(name)
      const stored = await this.source.getBase(name)
      // The descriptor read above: the password is resolved for the target it goes to.
      const secret = stored === undefined ? null : await this.source.getSecret(name, stored)
      signal.throwIfAborted()
      // Another call replaced or dropped the slot while this one read: what it read may be newer — read again.
      const settled = this.cache.get(name) === seen
      if (settled || reads === MAX_SOURCE_READS) return { stored, secret, settled }
    }
  }

  /** Build an entry for the connection {@link resolve} read; `signal` ends its wait for the schema. */
  private async build(name: string, connection: Connection, signal: AbortSignal, mode: BuildMode): Promise<PoolEntry> {
    // Validate the loaded connection (incl. IANA timezone) BEFORE the multi-MB
    // $metadata download, so a bad hand-edited config.json fails instantly with a
    // clear message instead of after a full fetch. upsertConnection validates on
    // the add path; a hand-edited / migrated config.json bypasses that.
    validateConnection(connection)

    // The schema first — the source's `signal` ends this call's wait, the download being shared, and
    // abortDownloads the download itself (#233). Then the client, on the schema now in memory.
    const load = () =>
      mode === 'refresh'
        ? this.schemas.refresh(connection, { signal, fetch: this.loadFetch(signal) })
        : this.schemas.get(connection, { signal, fetch: this.loadFetch(signal) })
    try {
      await load()
    } catch (err) {
      // A load this call joined, begun under a signal abortDownloads has since aborted — not this call's: once more.
      if (signal.aborted || !(err instanceof Error && err.name === 'AbortError')) throw err
      await load()
    }
    // No password kept: the source forgets a schema by its root and login alone.
    this.schemaKeys.set(schemaKey(connection), {
      baseUrl: connection.baseUrl,
      auth: { username: connection.auth.username, password: '' },
    })
    const client = await createClient(connection, { schemaSource: this.schemas })
    return { name, connection, client }
  }

  /**
   * Drop `name`'s client, so the next {@link get} builds a new one — after its
   * password or login changed, or it was removed. The schema stays in the
   * source while a connection of its root and login is configured: a new
   * client of the same root and user name reads by it.
   */
  forget(name: string): void {
    this.cache.delete(name)
    void this.releaseUnused()
  }

  /**
   * Forget the schemas in memory no configured connection reads by — after a
   * {@link loadSchema} whose change was then not saved (#386). Never failing:
   * it only frees memory.
   */
  releaseUnusedSchemas(): Promise<void> {
    return this.releaseUnused()
  }

  /** {@link releaseSchemas} over the connections the source lists now — never failing: it only frees memory. */
  private async releaseUnused(): Promise<void> {
    try {
      this.releaseSchemas(await this.source.listBases())
    } catch {
      // The next listing, forget or rebuild tries again.
    }
  }

  /**
   * Forget the schemas in memory of the roots and logins none of `bases` has
   * — a connection removed, or its login or URL changed — so a long-running
   * server does not keep each one it ever loaded. A store keeps its copy.
   */
  private releaseSchemas(bases: readonly StoredConnection[]): void {
    const used = new Set<string>()
    for (const b of bases) {
      try {
        used.add(schemaKey({ baseUrl: b.baseUrl, auth: { username: b.login } }))
      } catch {
        // A URL no client can be built for holds no schema.
      }
    }
    for (const [key, conn] of this.schemaKeys) {
      if (used.has(key)) continue
      this.schemas.delete(conn)
      this.schemaKeys.delete(key)
    }
  }

  /**
   * Abort every `$metadata` download of the pool's source in flight — which no
   * single call's cancel does, a download being shared by every call waiting
   * on its connection; those its clients started (past `ttl`, for a reply
   * that departs from the schema) among them — and drop the entries still
   * building, so the calls waiting on them fail and the next {@link get}
   * builds anew. For a host whose server closed; the entries already built
   * stay, their clients' requests untouched, and the pool stays usable.
   */
  abortDownloads(): void {
    this.downloads.abort()
    this.downloads = new AbortController()
    for (const [name, slot] of this.cache) if (this.building.has(slot.entry)) this.cache.delete(name)
  }
}

/**
 * A signal that aborts with an `AbortError` when `signal` does, whatever its
 * reason — an MCP cancel's is a string: a read that joined the download it
 * ends then tells it from its own failure, and loads once more. `dispose`
 * takes its listener off `signal`, which may outlive the call.
 */
function endedAsAbort(signal: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abort = (): void => controller.abort(new DOMException('The connection check was cancelled', 'AbortError'))
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  return { signal: controller.signal, dispose: () => signal.removeEventListener('abort', abort) }
}
