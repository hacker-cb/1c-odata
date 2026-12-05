import { type AuthOptions, assertAuthHeader } from '../auth/basic.js'
import {
  assertFetch,
  assertTimeout,
  DEFAULT_RETRY_POLICY,
  type FetchLike,
  type RetryPolicy,
} from '../client/options.js'
import { assertConnection, assertServiceRoot, type Connection, connectionAuth, pinConnection } from '../connection.js'
import { MetadataError } from '../errors.js'
import { requestWithRetry } from '../http/retry.js'
import { credentialScrub, type Scrub } from '../http/secrets.js'
import { normalizeBaseUrl } from '../url-builder.js'
import type { MetadataIndex } from '../validate.js'
import { parseEdmx } from './edmx-parser.js'
import { buildMetadataIndexFromModel } from './index-builder.js'

/** Default `$metadata` download timeout (ms). */
const DEFAULT_FETCH_TIMEOUT = 120_000

/**
 * The retry policy the `$metadata` download uses when none is given
 * (`SchemaSourceOptions.retry`): `DEFAULT_RETRY_POLICY`
 * without `504` — up to 3 retries on a `NetworkError` (connection refused or
 * reset, DNS, TLS) or a `502` / `503`, with pauses of up to 200, 400 and
 * 800 ms (full jitter: each a random part of that).
 *
 * Unlike `ODataV3Client`, whose retries stay off until a policy is given, the
 * download retries by default: it is one idempotent GET at startup, and a
 * short outage of the base or a balancer's `503` would otherwise fail
 * `createClient`, a `SchemaSource` load and the MCP server's schema load
 * outright.
 *
 * What is not retried: a `TimeoutError` (the per-attempt `timeout`), a
 * caller's abort, a non-EDMX body, and every other status — `504` among them,
 * a gateway that gave up waiting for a hung base, where another attempt would
 * only wait as long again. A `NetworkError` is retried however late it came:
 * a connection reset after most of a 10+ MB body was read starts the download
 * anew, so in the worst case it takes up to `1 + maxRetries` times `timeout`,
 * plus the pauses.
 * The `signal` ends a pause between attempts at once.
 *
 * Pass `retry: DEFAULT_RETRY_POLICY` to retry `504` too, spread this one to
 * tweak a field (`{ ...DEFAULT_METADATA_RETRY_POLICY, maxRetries: 1 }`), or
 * `retry: false` for a single attempt. Deeply frozen, as the client's is.
 *
 * @public
 */
export const DEFAULT_METADATA_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze<RetryPolicy>({
  ...DEFAULT_RETRY_POLICY,
  retryableStatuses: Object.freeze([502, 503]) as number[],
})

/**
 * Options for {@link fetchMetadataXml}.
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`.
 */
export interface FetchMetadataXmlOptions {
  /** Service root — no query string or fragment (`InvalidArgumentError`). */
  baseUrl: string
  /** Materialised auth (use `connectionAuth(conn)` for Connection-driven flows). */
  auth: AuthOptions
  /**
   * Download timeout (ms). Default: 120 000 — `$metadata` is 10+ MB on real
   * bases. `0` = no timeout. Anything but a finite non-negative number —
   * `null`, a string, `NaN`, a negative number, `Infinity` — is an
   * `InvalidArgumentError` (`argument: 'timeout'`) before the download.
   */
  timeout?: number
  /**
   * Abort the download externally (combined with the timeout signal). It also
   * ends a pause between retries at once, and no further attempt starts.
   */
  signal?: AbortSignal
  /**
   * Retry policy for the download. Default: {@link DEFAULT_METADATA_RETRY_POLICY}
   * — retries on by default, unlike `ODataV3Client`'s. `false` makes a single
   * attempt. `timeout` bounds each attempt, not the whole download.
   */
  retry?: RetryPolicy | false
  /** The `fetch` to download with — `globalThis.fetch`, read at the request, where left out. */
  fetch?: FetchLike
}

/**
 * Fetch `$metadata` XML from a 1С OData endpoint via Basic auth.
 *
 * A transient failure is retried per {@link FetchMetadataXmlOptions.retry}
 * (on by default — {@link DEFAULT_METADATA_RETRY_POLICY}). Returns the raw
 * XML body. Non-2xx responses surface as a typed `HTTPError`
 * (or one of its subclasses such as `PermissionError`) thrown from
 * `@1c-odata/client`'s transport pipeline — see `mapResponseToError`. The
 * thrown error's message includes the status code.
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`.
 */
export async function fetchMetadataXml(opts: FetchMetadataXmlOptions): Promise<string> {
  // `$metadata` is appended to the root as written: a query or fragment would come before it (#309), whitespace
  // at an end change the address, and an `undefined` from untyped code fail as a bare TypeError (#320).
  // Read once: the value checked is the value requested. Credentials in the
  // root are refused there too, as the README promises: Node's fetch would
  // refuse the URL itself, and the error would carry it whole (#333).
  const baseUrl = opts.baseUrl
  assertServiceRoot(baseUrl, 'baseUrl')
  // A built header, as the client's constructor takes it (#345).
  const authorization = assertAuthHeader(opts.auth, 'auth')
  // `=== undefined`, not `??`: a `null` is refused, not taken for the default (#352).
  const timeout = opts.timeout
  assertTimeout(timeout, 'timeout')
  const fetch = opts.fetch
  assertFetch(fetch, 'fetch')
  const trimmedBase = normalizeBaseUrl(baseUrl)
  const url = `${trimmedBase}/$metadata`
  const retry = opts.retry
  const raw = await requestWithRetry(
    {
      method: 'GET',
      url,
      headers: {
        Authorization: authorization,
        Accept: 'application/xml',
      },
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    },
    // `=== undefined`, not `??`: a `null` from untyped code reaches the policy
    // check and is refused, as it is on the client, instead of meaning the default.
    {
      timeout: timeout === undefined ? DEFAULT_FETCH_TIMEOUT : timeout,
      retry: retry === undefined ? DEFAULT_METADATA_RETRY_POLICY : retry,
      ...(fetch !== undefined ? { fetch } : {}),
    },
  )
  // The body goes into the error past the transport, which scrubs only what it throws itself: an echo of
  // this request's own Authorization is scrubbed here.
  assertEdmxResponse(raw, url, credentialScrub([authorization]))
  return raw.body
}

/**
 * `<edmx:Edmx>` as the document root: optional XML declaration, optional leading
 * comments, then the root open tag (followed by whitespace, `/`, or `>`).
 *
 * A comment's body never crosses `-->` (nor the declaration's `?>`): with a
 * lazy `[\s\S]*?` there, a run of comments could be split into groups in
 * exponentially many ways, and a non-EDMX body of a few dozen comments would
 * block the event loop on a failed match.
 */
const EDMX_ROOT_RE = /^(?:<\?xml(?:(?!\?>)[\s\S])*\?>\s*)?(?:<!--(?:(?!-->)[\s\S])*-->\s*)*<edmx:Edmx[\s/>]/

/**
 * Guard against a non-EDMX 2xx response — the most common dynamic-path failure
 * is an unauthenticated request being redirected to an HTML login/portal page,
 * or a wrong base URL serving `index.html` / an OData service document. Without
 * this the body flows into `parseEdmx` and surfaces as a cryptic "Expected
 * <edmx:Edmx> root element"; worse, `fetchMetadataXml`'s raw callers never
 * parse it and could persist the wrong document silently. So require the `<edmx:Edmx>` root
 * here — exactly what `parseEdmx` looks for — and fail loudly with the URL,
 * status, content-type, and a body snippet otherwise.
 */
function assertEdmxResponse(
  raw: { status: number; headers: Record<string, string>; body: string },
  url: string,
  scrub: Scrub,
): void {
  const body = raw.body.replace(/^\uFEFF/, '').trimStart()
  // Require `<edmx:Edmx>` as the ROOT element (case-sensitive \u2014 exactly what
  // `parseEdmx`/fast-xml-parser key on), anchored after an optional XML
  // declaration and leading comments. An unanchored substring scan would let a
  // non-EDMX body that merely contains the text slip through; a case-insensitive
  // one would accept a root `parseEdmx` then rejects. Bounded slice keeps this
  // off the multi-MB tail (the root always sits at the very top).
  if (EDMX_ROOT_RE.test(body.slice(0, 8192))) return
  const contentType = scrub(raw.headers['content-type'] ?? '(none)')
  // Scrubbed before it is cut: a secret across the cut would leave a part of itself otherwise.
  const snippet = scrub(body.slice(0, 8192)).slice(0, 200).replace(/\s+/g, ' ').trim()
  throw new MetadataError(
    `Expected an EDMX ($metadata) document from ${url}, but the response was not EDMX (status ${raw.status}, content-type ${contentType}). The base URL is likely wrong, or an unauthenticated request was redirected to a login/portal page. First bytes: ${snippet}`,
    { request: { method: 'GET', url } },
  )
}

/**
 * Options for {@link fetchMetadataIndex}.
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`.
 */
export interface FetchMetadataIndexOptions {
  /** Download timeout (ms). Default: 120 000. What it takes: `FetchMetadataXmlOptions.timeout`. */
  timeout?: number
  /** Abort the download externally, a pause between retries included. */
  signal?: AbortSignal
  /**
   * Retry policy for the `$metadata` download. Default:
   * {@link DEFAULT_METADATA_RETRY_POLICY}; `false` makes a single attempt.
   */
  retry?: RetryPolicy | false
  /** The `fetch` to download with — `globalThis.fetch` where left out. */
  fetch?: FetchLike
}

/**
 * Download `$metadata` from the connection's base and build a runtime
 * {@link MetadataIndex} in one step: `fetchMetadataXml` → `parseEdmx` →
 * `buildMetadataIndexFromModel`, with the default data shape: a
 * connection's `shape` is its client's to apply, and the schema of a base is
 * one whatever shape its clients read with. What `SchemaSource` loads a
 * base's schema with; the public way is `defaultSchemaSource.get(conn)`,
 * which caches it.
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`.
 */
export async function fetchMetadataIndex(
  conn: Connection,
  opts: FetchMetadataIndexOptions = {},
): Promise<MetadataIndex> {
  // What the download uses, before it — the rules of `validateConnection`
  // for the object, the root, `auth` and `shape`, an empty password allowed (a
  // user of 1С may have one): a missing `auth` or a `null` connection from
  // untyped code failed as a TypeError (#320, #333). `serverTimezone` is not
  // used here, so not checked. Checked and used from one reading of `conn`:
  // the values checked are the values sent, whatever changes `conn` meanwhile (#345).
  const pinned = pinConnection(conn)
  assertConnection(pinned, { allowEmptyPassword: true, checkTimezone: false })
  const { baseUrl } = pinned
  // `fetchMetadataXml` checks the timeout and supplies its default — a `null`
  // reaches that check rather than meaning the default (#352).
  const timeout = opts.timeout
  const auth = connectionAuth(pinned)
  const xml = await fetchMetadataXml({
    baseUrl,
    auth,
    ...(timeout !== undefined ? { timeout } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
  })
  const model = parseEdmxWithContext(xml, `${normalizeBaseUrl(baseUrl)}/$metadata`, credentialScrub([auth.header]))
  return buildMetadataIndexFromModel(model)
}

/**
 * Parse fetched EDMX, attaching the source URL to its failure. Without this, a
 * parse failure on a live `$metadata` gives no hint which base produced the
 * bad XML — the first thing you need in a multi-target / multi-tenant setup.
 *
 * The failure quotes the document — a name, a tag — and a body that echoes the
 * request's credentials would carry them into it: its message is scrubbed of
 * them, and the parser's own error is not kept as `cause`, which would carry
 * the text unscrubbed.
 */
function parseEdmxWithContext(xml: string, url: string, scrub: Scrub): ReturnType<typeof parseEdmx> {
  try {
    return parseEdmx(xml)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    throw new MetadataError(scrub(message), { request: { method: 'GET', url } })
  }
}
