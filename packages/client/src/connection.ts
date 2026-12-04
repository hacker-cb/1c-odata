import { type AuthOptions, BasicAuth } from './auth/basic.js'
import { InvalidArgumentError } from './errors.js'
import { normalizeBaseUrl } from './url-builder.js'

/**
 * TS representation for `Edm.Int64` (1С wire form is always a string). See
 * {@link DataShape.int64Mode} for the per-mode semantics.
 *
 * @public
 */
export type Int64Mode = 'number' | 'bigint' | 'string'

/**
 * TS representation for `Edm.DateTime`. See {@link DataShape.dateMode} for the
 * per-mode semantics.
 *
 * @public
 */
export type DateMode = 'date' | 'string'

/**
 * Data-shape contract — how `Edm.*` types and 1С composites map onto JS values.
 * MUST be identical at codegen-time (TS types emitted) and runtime (parser
 * output). Lives in @1c-odata/client because both layers consume it.
 *
 * @public
 */
export interface DataShape {
  /**
   * TS representation for Edm.Int64 (1С wire form is always string).
   * Default: 'number' — JS-natural arithmetic, fits 99.99% of 1С Int64 values
   *          (safe integer range is ±2^53; typical 1С Int64 fields like LineNumber
   *          are small counters well within range).
   * 'bigint' — precision-correct via native bigint. Use when values may exceed 2^53.
   *          The client serializes bigint write payloads as the wire string form
   *          automatically — read → write round-trips work out of the box.
   * 'string' — wire passthrough; no automatic conversion, user-managed.
   * In 'number' and 'bigint' a wire value that is neither null, a decimal
   * integer string within the 64-bit range nor a safe-integer JSON number
   * (`12x`, `1.5`, `''`, a JSON `1.5`) fails the read with a `ParseError`
   * naming the field.
   */
  int64Mode?: Int64Mode
  /**
   * TS representation for Edm.DateTime.
   * Default: 'date' — library auto-converts wire ↔ Date using serverTimezone,
   *          sentinel "0001-01-01T00:00:00" ↔ null both directions.
   * 'string' — full passthrough; user manages conversion via parseInZone/formatInZone.
   *          In this mode parser and write path do NOT touch Edm.DateTime fields.
   *          Sentinel visible as literal ONEC_EMPTY_DATE string.
   *          FILTER CAVEAT: DateOps mixin doesn't apply to string-typed DateTime fields —
   *          use raw(`<field> gt datetime'<iso>'`) escape hatch for date comparisons.
   */
  dateMode?: DateMode
}

/**
 * The resolved `DataShape` defaults — the single source of truth for the
 * `int64Mode: 'number'` / `dateMode: 'date'` choices applied independently by
 * `buildMetadataIndex` (the emitted `__metadata.json`), the CLI codegen, and
 * the runtime parser. Changing a default here keeps all three in lock-step
 * (the `metadata-parity` test pins their agreement).
 *
 * Frozen and `readonly`: it's a public export, so a consumer mutating it would
 * otherwise silently retune the library's default conversions process-wide.
 *
 * @public
 */
export const DEFAULT_SHAPE: Readonly<Required<DataShape>> = Object.freeze({ int64Mode: 'number', dateMode: 'date' })

/**
 * Runtime connection descriptor — the clean value-object passed to
 * `ODataV3Client` (via `clientOptionsFromConnection`), `createDynamicClient`,
 * and `fetchMetadataIndex`. Built from any source (env, DB, vault); a codegen
 * target references one of these. `baseUrl` MUST NOT contain userinfo — use
 * `parseConnectionUrl` to split a URL with credentials into `baseUrl` + `auth`.
 *
 * @public
 */
export interface Connection {
  /**
   * Clean `http:` / `https:` URL without userinfo, query string, fragment or
   * whitespace at its ends — the OData service root, every request path is
   * appended to it. `parseConnectionUrl` strips trailing slashes during URL
   * split; direct `baseUrl` assignments are passed through as-is.
   */
  baseUrl: string
  /** Basic auth credentials. Use `parseConnectionUrl` to split from a URL with userinfo. */
  auth: {
    username: string
    password: string
  }
  /**
   * IANA timezone of the 1С server (e.g., 'Europe/Moscow',
   * 'Asia/Yekaterinburg'). REQUIRED — no default applied. Wrong timezone
   * produces silent DateTime parse drift, so the library forces an explicit
   * choice rather than guessing.
   */
  serverTimezone: string
  /**
   * Data-mapping contract for this base — how `Edm.*` types and 1С composites
   * map onto JS values. The single home for `shape` across all paths: codegen
   * bakes it into `__metadata.json`, `fetchMetadataIndex` bakes it into the
   * runtime index, and `clientOptionsFromConnection` forwards it as the
   * client-level (schema-less) override.
   */
  shape?: DataShape
}

/**
 * Identity helper for type-safe runtime connection descriptors. Preserves
 * literal types via `const` inference, so a `Record` of connections keeps its
 * keys narrow.
 *
 * @example
 * ```ts
 * import { defineConnection, parseConnectionUrl } from '@1c-odata/client'
 *
 * const url = process.env.ONEC_URL
 * if (!url) throw new Error('Set ONEC_URL env var')
 *
 * export const trade = defineConnection({
 *   ...parseConnectionUrl(url),
 *   serverTimezone: 'Europe/Moscow',
 * })
 * ```
 *
 * @public
 */
export function defineConnection<const C extends Connection>(c: C): C {
  return c
}

/**
 * Refuse what cannot be an OData service root, before anything is sent to it:
 * - not a non-empty string (`undefined` from untyped code included);
 * - whitespace or a control character at either end — a root used as
 *   written goes to another address (`…/standard.odata%20/$metadata`).
 *   `edgeWhitespace: 'allow'` lets through what the WHATWG URL parser drops
 *   there (C0 controls and space), for a URL that is parsed and rebuilt from
 *   its parts, as `parseConnectionUrl` does; any other whitespace (a no-break
 *   space, a BOM) the parser keeps, percent-encoded into the path, so it is
 *   refused either way;
 * - a query string (`?…`) or a fragment (`#…`): every request path
 *   (`/$metadata`, `/<EntitySet>`, `/$count`) is appended to the root as a
 *   string, so a query would end up before it (`…/standard.odata?x=1/$metadata`)
 *   and the request goes elsewhere. Checked on the raw string — an empty `?`
 *   or `#` included, which a parsed `URL` drops;
 * - not a URL, or a scheme other than `http:` / `https:` — 1С serves OData
 *   over HTTP, and an `ftp:` root would fail only at the first request.
 *
 * Throws an `InvalidArgumentError` naming `argument`; the message carries no
 * part of the URL — a query may hold a token, a URL credentials. `hint` is
 * appended to the messages about the URL's syntax.
 *
 * Not public API: reached through the `/internal` subpath of this package, and
 * called by `validateConnection`, `parseConnectionUrl`, the `ODataV3Client`
 * constructor and `fetchMetadataXml`.
 */
export function assertServiceRoot(
  url: unknown,
  argument: string,
  opts: { edgeWhitespace?: 'refuse' | 'allow'; hint?: string } = {},
): asserts url is string {
  const hint = opts.hint ?? ''
  if (typeof url !== 'string' || url === '') {
    throw new InvalidArgumentError(`${argument} is required — the OData service root, a non-empty http(s) URL`, {
      argument,
      received: url,
    })
  }
  // Under 'allow', only what the URL parser itself drops — C0 controls and
  // space — may stand at the ends; a no-break space or a BOM it keeps, and
  // percent-encodes into the path.
  const bare = opts.edgeWhitespace === 'allow' ? trimParserEdges(url) : url
  if (isEdgeSpace(bare.charCodeAt(0)) || isEdgeSpace(bare.charCodeAt(bare.length - 1))) {
    throw new InvalidArgumentError(
      `${argument} must not begin or end with whitespace or a control character — the service root is used as written, and a request would go to another address`,
      { argument },
    )
  }
  if (/[?#]/.test(url)) {
    throw new InvalidArgumentError(
      `${argument} must not contain a query string (?…) or a fragment (#…) — it is the OData service root, and every request path is appended to it${hint}`,
      { argument },
    )
  }
  let protocol: string
  try {
    protocol = new URL(url).protocol
  } catch {
    // `cause` deliberately omitted: Node's ERR_INVALID_URL carries the raw
    // input on `.input`, which would leak credentials via util.inspect.
    throw new InvalidArgumentError(`${argument} is not a valid URL${hint}`, { argument })
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new InvalidArgumentError(`${argument} must be an http: or https: URL — 1С serves OData over HTTP`, {
      argument,
    })
  }
}

/**
 * Whether the UTF-16 unit `c` is whitespace or a control character a service
 * root must not begin or end with: a C0 control or space — what the WHATWG URL
 * parser drops at the ends while the raw string keeps it —, DEL or a C1
 * control (U+007F–U+009F), or any other Unicode whitespace (`\s`: a no-break
 * space, a BOM, …).
 */
function isEdgeSpace(c: number): boolean {
  return c <= 0x20 || (c >= 0x7f && c <= 0x9f) || /\s/.test(String.fromCharCode(c))
}

/** `url` without the C0 controls and spaces at its ends — what the WHATWG URL parser drops there. */
function trimParserEdges(url: string): string {
  let start = 0
  let end = url.length
  while (start < end && url.charCodeAt(start) <= 0x20) start++
  while (end > start && url.charCodeAt(end - 1) <= 0x20) end--
  return url.slice(start, end)
}

/** How to write a reserved character into the credentials of a connection URL. */
const ENCODE_CREDENTIALS_HINT =
  '. Percent-encode @ / ? # in the credentials (%40, %2F, %3F, %23), and : in the password (%3A) — a username cannot hold one'

/**
 * Split a URL with userinfo into a clean `baseUrl` + `auth`.
 *
 * INVARIANT — pure: no `process.env`, no I/O, no logging, no side effects.
 * Safe to call during config evaluation, in build steps, in tests. Do not
 * introduce env reads, fetch, or fs access here — those belong on the edge
 * (user config file, refresh-snapshots.ts).
 *
 * Throws `InvalidArgumentError` on malformed URL, a scheme other than
 * `http:` / `https:`, missing userinfo, credentials that are not valid
 * percent-encoding, or a query string or fragment (`?…`, `#…` — see
 * `Connection.baseUrl`; a reserved character in the credentials is
 * percent-encoded: `%3F` for `?`, `%23` for `#`), `argument: 'url'`.
 * Whitespace at the ends of `url` is dropped, as the URL parser drops it: the
 * returned `baseUrl` is rebuilt from the parsed parts.
 * Original URL is NOT included in the error message (credential-leakage
 * guard).
 *
 * @public
 */
export function parseConnectionUrl(url: string): {
  baseUrl: string
  auth: { username: string; password: string }
} {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // `cause` deliberately omitted: Node's ERR_INVALID_URL carries the raw
    // input on `.input` (surfaced via util.inspect / console.log), which
    // would leak credentials when the URL contains userinfo.
    throw new InvalidArgumentError(`Invalid URL — see RFC 3986 syntax${ENCODE_CREDENTIALS_HINT}`, {
      argument: 'url',
    })
  }
  // Whitespace at the ends is allowed here alone: the parser drops it, and the
  // root is rebuilt from the parsed parts — a URL read from a file or an env
  // var with its trailing newline still makes a clean `baseUrl`.
  assertServiceRoot(url, 'url', { edgeWhitespace: 'allow', hint: ENCODE_CREDENTIALS_HINT })
  if (parsed.username === '' || parsed.password === '') {
    throw new InvalidArgumentError('URL must contain credentials in user:password@host form', {
      argument: 'url',
    })
  }
  let username: string
  let password: string
  try {
    username = decodeURIComponent(parsed.username)
    password = decodeURIComponent(parsed.password)
  } catch {
    // A `%` with no two hex digits after it: a URIError would escape the
    // InvalidArgumentError contract. `cause` omitted — it would echo nothing
    // useful, and the credentials stay out of the error.
    throw new InvalidArgumentError(
      `URL credentials are not valid percent-encoded UTF-8 — a literal % is written %25, a non-ASCII character as its UTF-8 bytes${ENCODE_CREDENTIALS_HINT}`,
      { argument: 'url' },
    )
  }
  const pathname = normalizeBaseUrl(parsed.pathname)
  const baseUrl = `${parsed.protocol}//${parsed.host}${pathname}`
  return { baseUrl, auth: { username, password } }
}

/**
 * Validate a Connection: throws InvalidArgumentError on the first failed
 * check. Use in tests and programmatic flows when constructing Connection
 * manually. CLI `loadConfig` calls this internally.
 *
 * @public
 */
export function validateConnection(c: unknown): asserts c is Connection {
  assertConnection(c, { allowEmptyPassword: false, checkTimezone: true })
}

/**
 * The checks of {@link validateConnection}, in its order, with two rules
 * made optional: `allowEmptyPassword` takes a user of 1С with an empty
 * password, as `ODataV3Client` and `fetchMetadataIndex` do; without
 * `checkTimezone`, `serverTimezone` is not looked at — `fetchMetadataIndex`
 * does not use it. Used by `fetchMetadataIndex` / `createDynamicClient` to
 * refuse a bad connection before the `$metadata` download, not after it (#333).
 *
 * Not public API: reached through the `/internal` subpath of this package
 * (no internal tag: `stripInternal` would drop it from that subpath's types).
 */
export function assertConnection(
  c: unknown,
  opts: { allowEmptyPassword: boolean; checkTimezone: boolean },
): asserts c is Connection {
  if (!c || typeof c !== 'object') {
    throw new InvalidArgumentError('Connection must be an object', { received: c })
  }
  const conn = c as Partial<Connection>

  // A non-empty http(s) URL with no whitespace at its ends, query or fragment (#309, #320).
  assertServiceRoot(conn.baseUrl, 'baseUrl')
  const parsedUrl = new URL(conn.baseUrl)
  if (parsedUrl.username || parsedUrl.password) {
    throw new InvalidArgumentError(
      'Connection.baseUrl must NOT contain credentials — use parseConnectionUrl() or set auth explicitly',
      { argument: 'baseUrl' },
    )
  }

  if (!conn.auth || typeof conn.auth !== 'object') {
    throw new InvalidArgumentError('Connection.auth is required', { argument: 'auth' })
  }
  if (!conn.auth.username || typeof conn.auth.username !== 'string') {
    throw new InvalidArgumentError('Connection.auth.username must be a non-empty string', {
      argument: 'auth.username',
    })
  }
  if (typeof conn.auth.password !== 'string' || (!opts.allowEmptyPassword && conn.auth.password === '')) {
    throw new InvalidArgumentError(
      opts.allowEmptyPassword
        ? 'Connection.auth.password must be a string — an empty one for a user of 1С without a password'
        : 'Connection.auth.password must be a non-empty string',
      { argument: 'auth.password' },
    )
  }

  if (!opts.checkTimezone) return
  if (!conn.serverTimezone || typeof conn.serverTimezone !== 'string') {
    throw new InvalidArgumentError('Connection.serverTimezone is required (IANA timezone, e.g. "Europe/Moscow")', {
      argument: 'serverTimezone',
      received: conn.serverTimezone,
    })
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: conn.serverTimezone })
  } catch {
    throw new InvalidArgumentError('Connection.serverTimezone is not a valid IANA timezone', {
      argument: 'serverTimezone',
      received: conn.serverTimezone,
    })
  }
}

/**
 * Build the materialised BasicAuth from a Connection's auth pair. The single
 * source of truth for connection-driven auth construction.
 *
 * @public
 */
export function connectionAuth(conn: Pick<Connection, 'auth'>): AuthOptions {
  return BasicAuth({ username: conn.auth.username, password: conn.auth.password })
}
