import { existsSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { type Connection, InvalidArgumentError, type RetryPolicy, validateConnection } from '@1c-odata/client'
import { assertConnection, assertRetryPolicy, assertTimeout } from '@1c-odata/client/internal'
import { loadConfig as c12Load, loadDotenv, SUPPORTED_EXTENSIONS } from 'c12'
import { normalizeInclude } from './codegen/name-filter.js'

/**
 * A single codegen target — a {@link Connection} plus build-only options. The
 * connection is the same runtime descriptor the application uses; the target
 * *wraps* it with codegen settings rather than dissolving its fields, so
 * runtime/secret config and build config stay separable.
 *
 * @public
 */
export interface CodegenTarget {
  /**
   * Runtime connection descriptor for this base. Used by `1c-odata fetch` to
   * download `$metadata`; its `shape` is baked into the emitted
   * `__metadata.json` by `1c-odata generate`.
   */
  connection: Connection
  /** Whitelist of entity-type names. Globs supported (`Catalog_*`). Closure auto-expands. */
  include?: string[]
  /** Per-target override of `fetchTimeout` (ms) for `1c-odata fetch`; what it takes: `CodegenConfig.fetchTimeout`. */
  fetchTimeout?: number
  /**
   * Per-target override of `fetchRetry` for `1c-odata fetch` — `false` here
   * makes a single attempt for this target whatever the config-level value.
   */
  fetchRetry?: RetryPolicy | false
}

/**
 * Top-level codegen config — what `1c-odata.config.ts` exports. Consumed only
 * by the `1c-odata` CLI (`fetch` + `generate`). The application runtime builds
 * its {@link Connection}s directly (e.g. via `defineConnection`) and never
 * imports this file, so build-time settings and secrets stay out of the
 * runtime graph.
 *
 * @public
 */
export interface CodegenConfig {
  /** Directory for `<target>.xml` snapshots. Default: `./metadata`. */
  metadataDir?: string
  /** Directory for generated TS files. Default: `./generated`. */
  generatedDir?: string
  /**
   * Default timeout for `1c-odata fetch` (ms), per attempt. Default: `120_000`;
   * `0` = no timeout. A finite non-negative number — anything else (`null`,
   * `'30s'` from a `.1c-odatarc`, `NaN`, a negative number, `Infinity`) is an
   * `InvalidArgumentError` (`argument: 'fetchTimeout'`), at either level.
   * Checked by `loadConfig`.
   */
  fetchTimeout?: number
  /**
   * Retry policy of the `$metadata` download in `1c-odata fetch`. Default:
   * `DEFAULT_METADATA_RETRY_POLICY` from `@1c-odata/metadata` — up to 3
   * retries on a network failure or a `502` / `503`. `fetchTimeout` bounds each
   * attempt, so a base answering `503` slowly can take up to `1 + maxRetries`
   * times it; `false` makes a single attempt. Checked by `loadConfig`.
   */
  fetchRetry?: RetryPolicy | false
  /**
   * Map of target name → codegen target — a plain object, not an array. A
   * name is a file name: `metadata/<name>.xml`, `generated/<name>/`. So it is
   * letters, digits, `_`, `.` and `-` only, neither beginning nor ending with
   * a `.` nor holding `..`, and not a name Windows reserves (`con`, `nul`,
   * `com1`, …); two names may not differ only in case or Unicode form.
   * Checked by `loadConfig`, `runFetch` and `runGenerate`.
   */
  targets: Record<string, CodegenTarget>
}

/**
 * Identity helper for a type-safe `1c-odata.config.ts`. Preserves literal
 * types via `const` inference, so `targets` keeps its keys narrow.
 *
 * @example
 * ```ts
 * import { defineCodegenConfig } from '@1c-odata/cli'
 * import { parseConnectionUrl } from '@1c-odata/client'
 *
 * const url = process.env.ONEC_URL
 * if (!url) throw new Error('Set ONEC_URL env var')
 *
 * export default defineCodegenConfig({
 *   targets: {
 *     trade: {
 *       connection: { ...parseConnectionUrl(url), serverTimezone: 'Europe/Moscow' },
 *       include: ['Catalog_*', 'Document_*'],
 *     },
 *   },
 * })
 * ```
 *
 * @public
 */
export function defineCodegenConfig<const C extends CodegenConfig>(c: C): C {
  return c
}

export interface LoadResult {
  config: CodegenConfig
  configFile: string
  cwd: string
}

/**
 * Validate one codegen target — its connection, `fetchTimeout` and `fetchRetry` —
 * re-throwing as a prefixed `InvalidArgumentError` so CLI output names the bad
 * record and callers keep the typed class identity (C-4 contract).
 */
function validateTarget(name: string, target: CodegenTarget): void {
  const checked = checkTarget(name, target, { allowEmptyPassword: false })
  // A single glob as a bare string is handed on as a list of one (#334). A list
  // is left as it is; a frozen target keeps its string — `runFetch` /
  // `runGenerate` normalize it again (`pickTargets`).
  if (checked.include !== target.include) Reflect.set(target, 'include', checked.include)
}

/**
 * Check one codegen target by the rules `loadConfig` applies — a
 * `connection` that passes `validateConnection`, an
 * `include` that passes `normalizeInclude`, a `fetchTimeout`, a `fetchRetry` policy — the error
 * naming the target. Returns the target with `include` normalized (a bare
 * glob as a list of one), the target given where nothing changes; the target
 * itself is not changed. `runFetch` and `runGenerate` check a config from code
 * with it before any target is fetched or generated (#346) — taking, as
 * `fetchMetadataIndex` does, a user of 1С with an empty password, which they
 * always fetched with; `loadConfig` does not.
 */
export function checkTarget(name: string, target: CodegenTarget, opts: { allowEmptyPassword: boolean }): CodegenTarget {
  // Name the missing `connection` explicitly — the most likely migration
  // mistake is writing the old flat shape under a target instead of nesting it
  // under `connection:`. A bare validateConnection(undefined) would only say
  // "Connection must be an object", which doesn't point at the fix.
  if (!target || typeof target !== 'object' || target.connection === undefined) {
    throw new InvalidArgumentError(`Target "${name}" must declare a "connection"`, { argument: 'connection' })
  }
  return withTargetName(name, () => {
    const { connection, fetchTimeout, fetchRetry } = target
    if (opts.allowEmptyPassword) assertConnection(connection, { allowEmptyPassword: true, checkTimezone: true })
    else validateConnection(connection)
    const include = normalizeInclude(target.include)
    assertTimeout(fetchTimeout, 'fetchTimeout')
    assertRetryPolicy(fetchRetry, 'fetchRetry')
    if (include === target.include || include === undefined) return target
    // The fields by name: a spread drops a getter on a class's prototype.
    return {
      connection,
      include,
      ...(fetchTimeout !== undefined ? { fetchTimeout } : {}),
      ...(fetchRetry !== undefined ? { fetchRetry } : {}),
    }
  })
}

/**
 * Run `check`, re-throwing its `InvalidArgumentError` prefixed with the
 * target's name — `argument` and `received` kept, the original as `cause`.
 */
function withTargetName<T>(name: string, check: () => T): T {
  try {
    return check()
  } catch (e) {
    if (e instanceof InvalidArgumentError) {
      const opts: ConstructorParameters<typeof InvalidArgumentError>[1] = { cause: e }
      if (e.argument !== undefined) opts.argument = e.argument
      if (e.received !== undefined) opts.received = e.received
      throw new InvalidArgumentError(`Target "${name}": ${e.message}`, opts)
    }
    throw e
  }
}

/**
 * Names Windows reserves for devices, whatever follows the first dot —
 * `con.trade` is the console too. The device list of `writer.ts`'s
 * `WINDOWS_DEVICE`, which a target's own files are written past.
 */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i

/**
 * Refuse a `targets` that is not a map of usable names (#346). Each name
 * becomes a file and a directory — `<metadataDir>/<name>.xml`,
 * `<generatedDir>/<name>/` — so:
 * - `targets` is a plain object: an array (a JSON config's `[{ connection }]`)
 *   made targets `0`, `1`;
 * - a name is letters, digits, `_`, `.` and `-` — no path separator, so
 *   `archive/../trade` cannot write `metadata/trade.xml` over the target
 *   `trade`; not `.`-led or `.`-ended (`.` is the directory itself, and
 *   Windows drops a final dot) and no `..`; not a device name Windows
 *   reserves, before its first dot or alone. Read in Unicode NFC, so a name
 *   typed decomposed (NFD, as macOS file names come) is the same name;
 * - no two names are one file on a case-insensitive file system (macOS,
 *   Windows) — compared in NFC, case-folded (`ς` and `σ`, `ſ` and `s` are one).
 *
 * Throws an `InvalidArgumentError` (`argument: 'targets'`) naming the target.
 */
export function assertTargetNames(targets: unknown): asserts targets is Record<string, CodegenTarget> {
  if (!isPlainObject(targets) || Array.isArray(targets)) {
    throw new InvalidArgumentError(
      Array.isArray(targets)
        ? 'targets must be an object mapping a target name to its target ({ trade: { connection } }), not an array'
        : 'targets must be an object mapping a target name to its target ({ trade: { connection } })',
      { argument: 'targets' },
    )
  }
  const seen = new Map<string, string>()
  for (const name of Object.keys(targets)) {
    const nfc = name.normalize('NFC')
    // `<name>.xml` is one path component: 255 bytes on ext4, NTFS and APFS alike (in UTF-8 on the first).
    // The paths are built from the name as written — measured as written, and in NFC, whichever is longer.
    if (Math.max(Buffer.byteLength(name), Buffer.byteLength(nfc)) + '.xml'.length > 255) {
      throw new InvalidArgumentError(
        `Target name ${JSON.stringify(name)} is too long — metadata/<name>.xml must fit a file name of 255 bytes`,
        { argument: 'targets', received: name },
      )
    }
    if (
      !/^[\p{L}\p{N}_.-]+$/u.test(nfc) ||
      nfc.startsWith('.') ||
      nfc.endsWith('.') ||
      nfc.includes('..') ||
      WINDOWS_RESERVED.test(nfc)
    ) {
      throw new InvalidArgumentError(
        `Target name ${JSON.stringify(name)} is not a file name — it names metadata/<name>.xml and generated/<name>/: letters, digits, _ . - only, no . at either end, no .., not a Windows device name (con, nul, com1, …)`,
        { argument: 'targets', received: name },
      )
    }
    // Upper, then lower, twice: `toLowerCase` alone keeps `ς` / `σ` and `ſ` / `s`
    // apart, one round `ẞ` / `ß` (ẞ → ß, ß → SS → ss).
    const key = nfc.toUpperCase().toLowerCase().toUpperCase().toLowerCase()
    const other = seen.get(key)
    if (other !== undefined) {
      throw new InvalidArgumentError(
        `Target names ${JSON.stringify(other)} and ${JSON.stringify(name)} differ only in case or Unicode form — on macOS and Windows they are one file`,
        { argument: 'targets', received: name },
      )
    }
    seen.set(key, name)
  }
}

/**
 * Merge config layers — `$production` / `$env.<name>` under `NODE_ENV`,
 * `extends`, the rc file — the highest first, as c12 hands them (#321). Plain
 * objects merge key by key; anything else — an array (`include`,
 * `fetchRetry.retryableStatuses`) included — is taken whole from the highest
 * layer that sets it, so an override replaces a list and `[]` empties it.
 * c12's default (`defu`) concatenates arrays instead. A `null` or `undefined`
 * leaves the lower layer's value, as under `defu`.
 *
 * One list is still joined, as c12 joins it: the top-level `extends` where
 * both layers give a list — c12 reads it off the merged config to load the
 * layers below, so a `$production` with an `extends: [...]` of its own adds to
 * the base config's; a single path over another replaces it, as under `defu`.
 */
function mergeConfigLayers<T>(...layers: Array<T | null | undefined>): T {
  // Highest first, as `defu` takes them: what is merged so far lands over each next layer down.
  return layers.reduce<Record<string, unknown>>((merged, layer) => mergeOver(layer, merged, true), {}) as T
}

/**
 * `upper` over `lower`, key by key, as `defu` merges — `lower` copied whole,
 * each set key of `upper` over it, two plain objects merged deeper — except
 * that a list of `upper` replaces `lower`'s. A `lower` that is no plain
 * object counts as `{}`; `top` — the config's own level.
 */
function mergeOver(lower: unknown, upper: Record<string, unknown>, top = false): Record<string, unknown> {
  const out: Record<string, unknown> = isPlainObject(lower) ? { ...lower } : {}
  for (const key of Object.keys(upper)) {
    // Assigning `__proto__` would set the prototype; any other key, `constructor` too, is a plain own key.
    if (key === '__proto__') continue
    const value = upper[key]
    if (value === null || value === undefined) continue
    const below = out[key]
    if (top && key === 'extends' && Array.isArray(value) && Array.isArray(below)) {
      out[key] = [...value, ...below]
    } else {
      out[key] = isPlainObject(value) && isPlainObject(below) ? mergeOver(below, value) : value
    }
  }
  return out
}

/**
 * A `{…}` literal or an `Object.create(null)` — a module namespace among the
 * latter, as under `defu` — not an array or a class instance.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Load `1c-odata.config.ts` from the project root using c12.
 *
 * Auto-sources `.env` then `.env.local` (relative to `cwd`) before evaluating
 * the user's config file, so `process.env.ONEC_<NAME>_URL` is available when
 * the config file calls `parseConnectionUrl(process.env.ONEC_<NAME>_URL)` —
 * and before c12 reads `NODE_ENV`, so a `NODE_ENV` set there selects the
 * `$production` / `$env.<name>` layer. A variable already set in the process
 * environment wins over both files; `.env.local` wins over `.env`. A second
 * call drops what the first loaded from its files, unless changed since;
 * calls run one at a time.
 *
 * Validates that:
 *   - an explicit `configFile` exists — as written, or with an extension c12
 *     loads appended; without one, a config file or a `.1c-odatarc` supplies
 *     the targets
 *   - `targets` is a non-empty object — not an array — and each target name
 *     is a file name (see `CodegenConfig.targets`)
 *   - each `target.connection` passes `validateConnection` (baseUrl without
 *     userinfo, non-empty auth, valid IANA serverTimezone)
 *   - each `target.include` is a list of non-empty strings with no
 *     whitespace at their ends (a single such string is taken as a list of one)
 *   - `fetchTimeout`, config-level and per target, is a finite non-negative
 *     number
 *   - `fetchRetry`, config-level and per target, is `false` or a whole
 *     `RetryPolicy`
 *
 * Connection.serverTimezone is required (no default applied). Wrong timezone
 * produces silent DateTime parse drift, so the library forces an explicit
 * choice rather than guessing.
 */
export function loadConfig(opts: { cwd: string; configFile?: string }): Promise<LoadResult> {
  // One call at a time: each loads its project's `.env` files into the one
  // `process.env` the config file then reads, and drops the last call's.
  const run = loading.then(() => load(opts))
  loading = run.catch(() => {})
  return run
}

let loading: Promise<unknown> = Promise.resolve()

async function load(opts: { cwd: string; configFile?: string }): Promise<LoadResult> {
  // One absolute directory for every read below, whatever the process's cwd does meanwhile.
  const cwd = resolve(opts.cwd)
  // Before c12 is called, so a mistyped `--config` fails before anything —
  // an rc file's `extends` included — is loaded (#334).
  const configFile = opts.configFile !== undefined ? resolveExplicitConfig(cwd, opts.configFile) : undefined
  // Auto-load `.env` then `.env.local` (later overrides earlier) before
  // evaluating the user's config file, matching the convention of Vite,
  // Drizzle Kit, Prisma, etc. Vars become available via `process.env` for
  // the `1c-odata.config.ts` evaluation step. CLI code itself does not read
  // any auth env var — this only sets up the user-config edge. Loaded here
  // rather than through c12's `dotenv` option: c12 takes its `envName` from
  // `NODE_ENV` before it loads the files (#334).
  await applyDotenv(cwd)
  const result = await c12Load<CodegenConfig>({
    cwd,
    name: '1c-odata',
    merger: mergeConfigLayers,
    // Relative to `cwd`, never absolute: c12 also looks for a file of this
    // name inside each directory an `extends` names, and an absolute one
    // there would be the main file again, loaded over and over.
    ...(configFile !== undefined ? { configFile: forC12(cwd, configFile) } : {}),
  })
  // c12 fills `configFile` with the path it looked for even when nothing is
  // there, and `_configFile` only with one it loaded.
  const loaded = result._configFile !== undefined ? resolve(result._configFile) : undefined
  if (configFile !== undefined && (loaded === undefined || !sameFile(loaded, configFile))) {
    throw new Error(`Config file not found: ${configFile}`)
  }
  const rcFile = resolve(cwd, '.1c-odatarc')
  const source = loaded ?? (existsSync(rcFile) ? rcFile : undefined)
  const config = result.config
  // An array or another non-object first: `targets: []` is no empty map.
  if (config?.targets !== undefined && config.targets !== null) assertTargetNames(config.targets)
  if (!config?.targets || Object.keys(config.targets).length === 0) {
    throw new Error(
      source !== undefined
        ? `Config at ${source} must declare at least one target`
        : `No 1c-odata.config.{ts,js,mjs} found in ${cwd}`,
    )
  }
  assertTimeout(config.fetchTimeout, 'fetchTimeout')
  assertRetryPolicy(config.fetchRetry, 'fetchRetry')
  // Validate each target's connection — per-target so CLI output names the
  // bad record (see validateTarget).
  for (const [name, target] of Object.entries(config.targets)) {
    validateTarget(name, target)
  }
  return {
    config,
    // The file the targets came from: the config file, else the rc file.
    configFile: source ?? rcFile,
    cwd,
  }
}

/**
 * `file` as c12 takes the main config's name: relative to `cwd` (`./` in
 * front, so a name such as `x.ts` is no package). Across Windows drives no
 * relative path exists, and the absolute one is all there is.
 */
function forC12(cwd: string, file: string): string {
  const rel = relative(cwd, file)
  if (isAbsolute(rel)) return rel
  return rel.startsWith('..') ? rel : `./${rel}`
}

/**
 * The file an explicit `configFile` names, resolved against `cwd` — as
 * written, or with an extension c12 loads appended, as c12 completes it.
 * c12 must then load that very file, never one of the same name under
 * `.config/` it falls back to (#334).
 */
function resolveExplicitConfig(cwd: string, configFile: string): string {
  const path = resolve(cwd, configFile)
  const stat = statSync(path, { throwIfNoEntry: false })
  if (stat?.isFile()) {
    if (extname(path) !== '') return path
    // c12 takes a path with no extension for a directory, and loads nothing from it.
    throw new Error(
      `Config file ${path} has no extension — c12 loads ${SUPPORTED_EXTENSIONS.join(', ')} files; a .1c-odatarc in the project root is read without --config`,
    )
  }
  const found = SUPPORTED_EXTENSIONS.map((ext) => path + ext).find(isFile)
  if (found !== undefined) return found
  if (stat?.isDirectory()) throw new Error(`Config file ${path} is a directory — name the config file in it`)
  throw new Error(`Config file not found: ${path}`)
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

/** One file under two paths — c12 reports the one it loaded by its real path. */
function sameFile(a: string, b: string): boolean {
  try {
    return realpathSync.native(a) === realpathSync.native(b)
  } catch {
    return false
  }
}

/** What `applyDotenv` set in `process.env` on its last call, and to what. */
const fromDotenv = new Map<string, string>()

/**
 * Load `.env` then `.env.local` from `cwd` into `process.env`. A variable the
 * environment already holds wins over both files, and `.env.local` over
 * `.env`. What the previous call loaded from its files, and nobody changed
 * since, is dropped first — so a second `loadConfig` in one process, for
 * another project or after the caller set `NODE_ENV` itself, sees that
 * project's files and the caller's values, never the last project's files
 * (c12's own loader lets a file overwrite a value set after it, #334). A
 * value set since to the very one the files gave counts as loaded.
 */
async function applyDotenv(cwd: string): Promise<void> {
  for (const [key, value] of fromDotenv) {
    if (process.env[key] === value) delete process.env[key]
  }
  fromDotenv.clear()
  // A copy, so c12's loader keeps no record of it; the process's values stay
  // in it, for `${VAR}` in the files to read them.
  const copy = { ...process.env }
  const env = await loadDotenv({ cwd, fileName: ['.env', '.env.local'], env: copy, interpolate: true }).finally(() =>
    // c12 records the keys it loaded per environment object, for good; this one is used once.
    // `__c12_dotenv_vars__` is c12's own global (declared in its types), read as of c12 3.3.4.
    globalThis.__c12_dotenv_vars__?.delete(copy),
  )
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('_') || value === undefined || process.env[key] !== undefined) continue
    process.env[key] = value
    fromDotenv.set(key, value)
  }
}
