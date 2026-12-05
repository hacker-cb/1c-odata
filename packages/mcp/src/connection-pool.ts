import {
  type Connection,
  createClient,
  type DataShape,
  InvalidArgumentError,
  type ODataV3Client,
  type SchemaGetOptions,
  SchemaSource,
  validateConnection,
} from '@1c-odata/client'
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
   * Where the schemas come from. Default: a source of the pool's own, with no
   * store and a `$metadata` download timeout of {@link DEFAULT_METADATA_TIMEOUT_MS}.
   */
  schemaSource?: SchemaSource
}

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
  private readonly schemas: SchemaSource
  private readonly cache = new Map<string, CacheSlot>()
  /** The signal of the `$metadata` downloads started since the last {@link abortDownloads}. */
  private downloads = new AbortController()
  /** The builds still in flight — what {@link abortDownloads} drops from the cache. */
  private readonly building = new Set<Promise<PoolEntry>>()

  constructor(source: ConnectionSource, opts: ConnectionPoolOptions = {}) {
    this.source = source
    this.schemas = opts.schemaSource ?? new SchemaSource({ timeout: DEFAULT_METADATA_TIMEOUT_MS })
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
    // Taken before the source reads: a call still reading when abortDownloads runs fails with the rest.
    const signal = this.downloads.signal
    const { stored, secret, settled } = await this.readSource(name, signal)

    // From here to the cache write nothing awaits: concurrent calls see one slot.
    if (stored === undefined) {
      if (settled) this.cache.delete(name)
      throw new InvalidArgumentError(`No connection named "${name}"`, { argument: 'connection' })
    }
    const descriptor = descriptorKey(stored)
    const cached = this.cache.get(name)
    if (cached?.descriptor === descriptor && (secret === null || cached.password === secret)) return cached.entry
    if (secret === null) {
      if (settled) this.cache.delete(name)
      const hint = this.source.missingSecretHint?.(name, stored)
      throw new InvalidArgumentError(`No password for "${name}".${hint !== undefined ? ` ${hint}` : ''}`, {
        argument: 'connection',
      })
    }

    const pending = this.build(name, connectionOf(stored, secret), signal)
    // The slot kept moving under this call: what it read may be older than what the movers cached.
    if (!settled) return pending
    const slot: CacheSlot = { entry: pending, descriptor, password: secret }
    this.cache.set(name, slot)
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

  /** Build an entry for the connection {@link get} read; `signal` aborts the `$metadata` download it starts. */
  private async build(name: string, connection: Connection, signal: AbortSignal): Promise<PoolEntry> {
    // Validate the loaded connection (incl. IANA timezone) BEFORE the multi-MB
    // $metadata download, so a bad hand-edited config.json fails instantly with a
    // clear message instead of after a full fetch. upsertConnection validates on
    // the add path; a hand-edited / migrated config.json bypasses that.
    validateConnection(connection)

    // The schema first, with a download the pool can abort (#233): the source's own `signal` only ends this
    // call's wait, the download being shared. Then the client, on the schema now in memory — never given the
    // aborting `fetch`, which would end its requests for good once the pool aborts.
    await this.schemas.get(connection, { signal, fetch: abortableFetch(signal) })
    const client = await createClient(connection, { schemaSource: this.schemas })
    return { name, connection, client }
  }

  /**
   * Load `name`'s schema from 1С again — joining a load already under way —
   * and answer with its entry, whose client reads by the new schema from its
   * next call. A schema {@link get} has just downloaded for this call is not
   * downloaded twice; one read from the store is.
   */
  async refresh(name: string): Promise<PoolEntry> {
    const asked = Date.now()
    const entry = await this.get(name)
    if (entry.client.schema.loadedAt >= asked) return entry
    const signal = this.downloads.signal
    await this.schemas.refresh(entry.connection, { signal, fetch: abortableFetch(signal) })
    return entry
  }

  /**
   * Drop `name`'s client, so the next {@link get} builds a new one — after its
   * password or login changed, or it was removed. The schema stays in the
   * source: a new client of the same root and user name reads by it.
   */
  forget(name: string): void {
    this.cache.delete(name)
  }

  /**
   * Abort every `$metadata` download this pool started — which no single
   * call's cancel does, a download being shared by every call waiting on its
   * connection — and
   * drop the entries still building, so the calls waiting on them fail and the
   * next {@link get} builds anew. For a host whose server closed; the entries
   * already built stay, and the pool stays usable.
   */
  abortDownloads(): void {
    this.downloads.abort()
    this.downloads = new AbortController()
    for (const [name, slot] of this.cache) if (this.building.has(slot.entry)) this.cache.delete(name)
  }
}

/**
 * `globalThis.fetch` — read at each request, so a test's interception holds —
 * aborted with `signal` too: a `$metadata` download the pool can end. The
 * transport rethrows the `AbortError`, which no retry policy retries.
 */
function abortableFetch(signal: AbortSignal): NonNullable<SchemaGetOptions['fetch']> {
  return async (url, init) => {
    signal.throwIfAborted()
    const own = init.signal
    return globalThis.fetch(url, {
      ...init,
      signal: own === null || own === undefined ? signal : AbortSignal.any([own, signal]),
    })
  }
}
