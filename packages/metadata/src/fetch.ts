import {
  type AuthOptions,
  type Connection,
  connectionAuth,
  DEFAULT_RETRY_POLICY,
  MetadataError,
  type MetadataIndex,
  normalizeBaseUrl,
  type RetryPolicy,
} from '@1c-odata/client'
import {
  assertAuthHeader,
  assertConnection,
  assertServiceRoot,
  assertTimeout,
  pinConnection,
  requestWithRetry,
} from '@1c-odata/client/internal'
import { buildMetadataIndex } from './index-builder.js'
import { parseEdmx } from './parser/edmx-parser.js'

/** Default `$metadata` download timeout (ms) — mirrors the CLI's `fetchTimeout` default. */
const DEFAULT_FETCH_TIMEOUT = 120_000

/**
 * The retry policy the `$metadata` download uses when none is given
 * (`retry` of {@link fetchMetadataXml}, {@link fetchMetadataIndex} and
 * `createDynamicClient`): `DEFAULT_RETRY_POLICY` from `@1c-odata/client`
 * without `504` — up to 3 retries on a `NetworkError` (connection refused or
 * reset, DNS, TLS) or a `502` / `503`, with pauses of up to 200, 400 and
 * 800 ms (full jitter: each a random part of that).
 *
 * Unlike `ODataV3Client`, whose retries stay off until a policy is given, the
 * download retries by default: it is one idempotent GET at startup, and a
 * short outage of the base or a balancer's `503` would otherwise fail
 * `createDynamicClient`, the MCP server's schema load and `1c-odata fetch`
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
 * @public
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
 * @public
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
    },
  )
  assertEdmxResponse(raw, url)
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
 * <edmx:Edmx> root element"; worse, `fetchMetadataXml`'s raw callers (including
 * `1c-odata fetch`, which writes the body straight to disk) never parse it and
 * would persist the wrong document silently. So require the `<edmx:Edmx>` root
 * here — exactly what `parseEdmx` looks for — and fail loudly with the URL,
 * status, content-type, and a body snippet otherwise.
 */
function assertEdmxResponse(raw: { status: number; headers: Record<string, string>; body: string }, url: string): void {
  const body = raw.body.replace(/^\uFEFF/, '').trimStart()
  // Require `<edmx:Edmx>` as the ROOT element (case-sensitive \u2014 exactly what
  // `parseEdmx`/fast-xml-parser key on), anchored after an optional XML
  // declaration and leading comments. An unanchored substring scan would let a
  // non-EDMX body that merely contains the text slip through; a case-insensitive
  // one would accept a root `parseEdmx` then rejects. Bounded slice keeps this
  // off the multi-MB tail (the root always sits at the very top).
  if (EDMX_ROOT_RE.test(body.slice(0, 8192))) return
  const contentType = raw.headers['content-type'] ?? '(none)'
  const snippet = body.slice(0, 200).replace(/\s+/g, ' ').trim()
  throw new MetadataError(
    `Expected an EDMX ($metadata) document from ${url}, but the response was not EDMX (status ${raw.status}, content-type ${contentType}). The base URL is likely wrong, or an unauthenticated request was redirected to a login/portal page. First bytes: ${snippet}`,
    { request: { method: 'GET', url } },
  )
}

/**
 * Options for {@link fetchMetadataIndex}.
 *
 * @public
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
  /**
   * Entity-type whitelist predicate — see
   * `BuildMetadataIndexOptions.filter`. Default: the full model.
   */
  filter?: (entityTypeName: string) => boolean
}

/**
 * Download `$metadata` from the connection's base and build a runtime
 * {@link MetadataIndex} in one step: `fetchMetadataXml` → `parseEdmx` →
 * `buildMetadataIndex` (with `conn.shape` applied).
 *
 * The result is plain JSON-serializable data — cache it with
 * `JSON.stringify` and revive with `parseMetadataIndex` from
 * `@1c-odata/client` to skip the (~seconds for a 15 MB EDMX) re-download
 * and re-parse on subsequent startups.
 *
 * @public
 */
export async function fetchMetadataIndex(
  conn: Connection,
  opts: FetchMetadataIndexOptions = {},
): Promise<MetadataIndex> {
  // What the download uses, before it — the rules of `validateConnection`
  // for the object, the root, `auth` and `shape`, an empty password allowed (a
  // user of 1С may have one): a missing `auth` or a `null` connection from
  // untyped code failed as a TypeError (#320, #333), a typo in `shape` was
  // baked into the index (#345). `serverTimezone` is not used
  // here, so not checked: a call without it, to cache the index, still works.
  // Checked and used from one reading of `conn`: the values checked are the
  // values sent and baked in, whatever changes `conn` meanwhile (#345).
  const pinned = pinConnection(conn)
  assertConnection(pinned, { allowEmptyPassword: true, checkTimezone: false })
  const { baseUrl, shape } = pinned
  // Before the download, as `fetchMetadataXml` checks it — a `null` here would
  // otherwise be taken for the default by `??` and never reach that check (#352).
  const timeout = opts.timeout
  assertTimeout(timeout, 'timeout')
  const xml = await fetchMetadataXml({
    baseUrl,
    auth: connectionAuth(pinned),
    timeout: timeout === undefined ? DEFAULT_FETCH_TIMEOUT : timeout,
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
  })
  const model = parseEdmxWithContext(xml, `${normalizeBaseUrl(baseUrl)}/$metadata`)
  return buildMetadataIndex(model, {
    ...(shape !== undefined ? { shape } : {}),
    ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
  })
}

/**
 * Parse fetched EDMX, attaching the source URL to any `MetadataError` that
 * doesn't already carry request context. Without this, a parse failure on a
 * live `$metadata` gives no hint which base produced the bad XML — the first
 * thing you need in a multi-target / multi-tenant setup.
 */
function parseEdmxWithContext(xml: string, url: string): ReturnType<typeof parseEdmx> {
  try {
    return parseEdmx(xml)
  } catch (e) {
    if (e instanceof MetadataError && e.request === undefined) {
      throw new MetadataError(e.message, { request: { method: 'GET', url }, cause: e })
    }
    throw e
  }
}
