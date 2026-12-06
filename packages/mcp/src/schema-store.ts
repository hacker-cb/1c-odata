import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, link, mkdir, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type SchemaEvent, SchemaSource, type SchemaSourceOptions, type SchemaStore } from '@1c-odata/client'
import { schemaStoreDir } from './config.js'
import { DEFAULT_METADATA_TIMEOUT_MS } from './constants.js'

/** A temp file older than this was left by a write that died before its `rename`. */
const ABANDONED_TMP_MS = 3_600_000
/** The names this store writes — a file of any other name in its directory is never deleted. */
const SCHEMA_FILE = /^[0-9a-f]{64}\.json$/
const TEMP_FILE = /^[0-9a-f]{64}\.json\.\d+\.[0-9a-f]{12}\.tmp$/

export interface FileSchemaStoreOptions {
  /** The directory the schemas live in — `<dataDir>/schemas` for the local server; made `0700` where missing. */
  dir: string
  /**
   * After each write, schema files not written for this long (ms) are deleted:
   * the source reads one older than its `ttl` as a miss, so pass that `ttl`.
   * Default `Infinity` — none.
   */
  maxAge?: number
}

/**
 * A `SchemaStore` over files, one per key: `<dir>/<sha256 of the key>.json`,
 * holding the value the `SchemaSource` wrote, as written. The name is a hash
 * so the user name in the key does not show in a directory listing; the value
 * itself carries the key (service root and user name, never a password) in
 * plain text, as `config.json` beside it does.
 *
 * - **`get`**: the file's text, `undefined` where there is none. A path that
 *   is no regular file — a symlink (not followed), a directory, a FIFO
 *   (opened non-blocking, so it never hangs the read) — and any other failure
 *   to read is thrown — the source reads it as a miss and tells its
 *   `onEvent` (`store-error`). A file the source cannot read as its own value
 *   (cut short, edited, of another version) is a miss too, and the source's
 *   next write replaces it.
 * - **`set`**: a temp file beside the target, created exclusively (`wx`, so
 *   a planted file or symlink is refused rather than followed) at `0600`,
 *   then renamed over it — a reader sees the old value or the new, whole.
 *   No lock: a write replaces the value whole, and two processes writing one
 *   key leave the last write to land, which the source allows for (#359).
 *   Then it deletes what no read would use: schema files past `maxAge`, and
 *   temp files over an hour old.
 *
 * @internal Not part of the semver-stable surface — see STABILITY.md.
 */
export class FileSchemaStore implements SchemaStore {
  readonly dir: string
  private readonly maxAge: number

  constructor(opts: FileSchemaStoreOptions) {
    this.dir = opts.dir
    this.maxAge = opts.maxAge ?? Number.POSITIVE_INFINITY
  }

  /** The file a key's schema lives in. */
  pathOf(key: string): string {
    return join(this.dir, `${createHash('sha256').update(key, 'utf8').digest('hex')}.json`)
  }

  async get(key: string): Promise<string | undefined> {
    let file: Awaited<ReturnType<typeof open>>
    try {
      // No-follow and non-blocking where the platform has them: a planted symlink is refused, a FIFO never waits.
      file = await open(
        this.pathOf(key),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      )
    } catch (err) {
      if (isCode(err, 'ENOENT')) return undefined
      throw err
    }
    try {
      if (!(await file.stat()).isFile()) throw new Error(`${this.pathOf(key)} is not a regular file`)
      return await file.readFile('utf8')
    } finally {
      await file.close()
    }
  }

  async set(key: string, value: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    // `mode` applies only to a directory `mkdir` creates: one already standing — an older install, a hand-made
    // one — is brought to 0700 too. Windows keeps its ACLs: no POSIX mode to set.
    if (process.platform !== 'win32') await chmod(this.dir, 0o700)
    const path = this.pathOf(key)
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(tmp, value, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(tmp, path)
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
    await this.prune(path)
  }

  /** Delete the schema files past `maxAge` and the abandoned temp files — best effort, never failing a write. */
  private async prune(keep: string): Promise<void> {
    let names: string[]
    try {
      names = await readdir(this.dir)
    } catch {
      return
    }
    const now = Date.now()
    for (const name of names) {
      const path = join(this.dir, name)
      const age = TEMP_FILE.test(name) ? ABANDONED_TMP_MS : SCHEMA_FILE.test(name) ? this.maxAge : undefined
      if (age === undefined || age === Number.POSITIVE_INFINITY || path === keep) continue
      try {
        const info = await stat(path)
        if (!info.isFile() || now - info.mtimeMs < age) continue
        // An abandoned temp file is no one's to replace: deleted as it stands.
        if (age === ABANDONED_TMP_MS) await unlink(path)
        else await this.discard(path, age)
      } catch {
        // Gone already, or not ours to delete: the next write tries again.
      }
    }
  }

  /**
   * Delete `path` where it is still older than `age` — moved aside first and
   * read there: a fresh file another process renamed over it since it was
   * read is put back rather than deleted, by a hard link — which never
   * replaces a newer one that has taken its place since; with no hard links
   * on the file system it is dropped instead.
   */
  private async discard(path: string, age: number): Promise<void> {
    const aside = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await rename(path, aside)
    if (Date.now() - (await stat(aside)).mtimeMs < age) {
      // A hard link never replaces a file: where a newer one took the place, or the file system has no hard
      // links, the fresh one moved aside is dropped — one download later, never a newer schema overwritten.
      await link(aside, path).catch(() => {})
    }
    await unlink(aside).catch(() => {})
  }
}

function isCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code
}

/**
 * The schema-source options of a data directory's connections — the
 * server's, and the CLI `test`'s pool ({@link ConnectionPoolOptions.schemas}):
 * schemas kept between runs in `<dataDir>/schemas` ({@link FileSchemaStore}).
 * A restart reads a base's schema from there while it is within the source's
 * `ttl` (its default, 24 h) instead of downloading it again. A store that
 * fails is a miss, never a failed call: it is told to `warn`, one line —
 * stderr by default, stdout being the MCP protocol's; what `warn` throws or
 * rejects with is dropped.
 */
export function dataDirSchemaOptions(
  dataDir: string,
  warn: (message: string) => unknown = (message) => process.stderr.write(`${message}\n`),
): SchemaSourceOptions {
  // The library's default, read off a source: the store deletes what the source would read as a miss.
  const ttl = new SchemaSource().ttl
  return {
    ttl,
    store: new FileSchemaStore({ dir: schemaStoreDir(dataDir), maxAge: ttl }),
    onEvent: (event: SchemaEvent) => {
      if (event.type !== 'store-error') return
      const reason = event.error instanceof Error ? event.error.message : String(event.error)
      // Returned: the source drops what an observer returns rejecting, as what it throws (an async `warn`).
      return warn(
        event.operation === 'get'
          ? `1c-odata-mcp: a stored schema could not be read (${reason}) — loading it from 1С.`
          : `1c-odata-mcp: a schema could not be stored (${reason}) — it is kept in memory only.`,
      )
    },
  }
}

/**
 * A {@link SchemaSource} over a data directory's schemas
 * ({@link dataDirSchemaOptions}), the `$metadata` download timeout the pool's
 * ({@link DEFAULT_METADATA_TIMEOUT_MS}) — for a CLI command that checks a
 * connection without a pool (`add`, `set-credentials`): the schema it loads is
 * written to `<dataDir>/schemas`, where the server's first read of the
 * connection finds it instead of downloading it again (#386).
 */
export function dataDirSchemaSource(dataDir: string): SchemaSource {
  return new SchemaSource({ timeout: DEFAULT_METADATA_TIMEOUT_MS, ...dataDirSchemaOptions(dataDir) })
}
