import type { AuthOptions } from '../auth/basic.js'
import { InvalidArgumentError } from '../errors.js'
import type { RequestHooks } from '../hooks/types.js'

/**
 * A `fetch` a client sends its requests with (`ClientOptions.fetch`): called as
 * `fetch(url, init)`, resolving to a `Response`. `globalThis.fetch` is one; so
 * is a wrapper adding an undici `dispatcher`.
 * @public
 */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/**
 * Per-client default options. See spec §3.6 / §4.10 for full semantics.
 * @public
 */
export interface ClientOptions {
  /**
   * Service root, e.g. `http://1c.example.com/odata/standard.odata` — no query
   * string or fragment (`InvalidArgumentError`): every request path is
   * appended to it. No credentials either (`http://user:pass@…` is refused):
   * they go in `auth`.
   */
  baseUrl: string
  /**
   * IANA timezone of the 1С server (e.g. 'Europe/Moscow'). REQUIRED. A fixed
   * UTC offset (`'+03:00'`) is refused — it ignores daylight saving; a zone
   * that never changes its offset has an `Etc/GMT…` name (`'Etc/GMT-3'`).
   */
  serverTimezone: string

  /**
   * Authentication strategy. Use `BasicAuth({ username, password })`.
   *
   * The client keeps the header in a private field: printing the client
   * (`console.log`, `util.inspect`, `JSON.stringify`) never shows it — and a
   * JavaScript `Proxy` wrapped around the client must call its methods with
   * the client itself as `this`, or they fail with a `TypeError`. It does
   * travel in every request's `headers` handed to `hooks` — `Authorization`
   * among them — so a hook that logs `req.headers` logs the credentials: drop
   * or mask that header in your hook. Hooks also get the response body as it
   * came (`ResponseEvent.body`, what `consoleHook({ logBodies: true })` logs),
   * an echo of the credentials included: the scrubbing below is the errors'. An error the client throws never carries
   * it: `HTTPError.message` / `.rawBody` / `.odata` and a `NetworkError`'s
   * message have the header, its credentials and (for `Basic`) the decoded
   * `user:password` and the password replaced by `[redacted]` wherever a
   * server or a proxy echoed them back. An error's `cause` (the platform's own
   * error) is passed on as it is.
   */
  auth: AuthOptions

  /**
   * Client-level "umbrella" signal — aborts ALL pending requests of this client
   * when fired, a call given its own `RequestOptions.signal` included, and ends
   * a retry's pause between attempts at once. Anything but an `AbortSignal` or
   * `undefined` is an `InvalidArgumentError` (`argument: 'opts.signal'`) when
   * the client is created.
   */
  signal?: AbortSignal

  /**
   * The `fetch` this client sends its requests with — `globalThis.fetch` by
   * default, read at each request (so a test double installed on `globalThis`,
   * MSW's among them, still answers). Give one to configure the network of this
   * client alone: a proxy, TLS (a corporate CA, a client certificate) or
   * connection limits through an undici dispatcher, or a stub for tests with no
   * global mock:
   *
   * ```ts
   * import { ProxyAgent } from 'undici' // an undici whose major matches Node's own
   * const dispatcher = new ProxyAgent({ uri: 'http://proxy.corp:3128', requestTls: { ca } })
   * const client = new ODataV3Client({
   *   ...clientOptionsFromConnection(conn),
   *   fetch: (url, init) => fetch(url, { ...init, dispatcher } as RequestInit),
   * })
   * ```
   *
   * It is called as `fetch(url, init)` — `url` a string, `init` carrying the
   * method, headers (`Authorization` among them), body and the request's
   * `signal`, which it must honour for the timeout and aborts to work — and
   * must resolve to a `Response`, following redirects as `fetch` does: a `3xx`
   * it returns is taken for a success. What it throws is taken for a network
   * failure (`NetworkError`, retried where the policy allows it), an abort for
   * the abort; what it resolves to that is no `Response` fails the call with
   * an `InvalidArgumentError` (`argument: 'fetch'`), never retried. Anything
   * but a function or `undefined` is an `InvalidArgumentError`
   * (`argument: 'opts.fetch'`) when the client is created. A call cannot
   * override it.
   */
  fetch?: FetchLike

  /**
   * Default per-request timeout in milliseconds, applied to every request
   * unless `RequestOptions.timeout` overrides it.
   *
   * **Omitting this option entirely disables the timeout** — requests wait
   * indefinitely. Set `0` to explicitly disable. There is NO hidden default
   * cap; production code should set a reasonable value (e.g. `30_000`).
   * A finite value above `2³¹ − 1` ms (about 24.8 days) is capped at it, the
   * longest delay a Node timer keeps; `TimeoutError.timeoutMs` then reports
   * the capped value. Anything but a finite non-negative number — `null`, a
   * string, `NaN`, a negative number, `Infinity` — is an `InvalidArgumentError`
   * (`argument: 'opts.timeout'`) when the client is created: none of them
   * means "no timeout", only `0` or leaving it out does.
   *
   * It bounds the exchange with 1С, `beforeRequest` included. It does not
   * bound `afterResponse` on a buffered call — the response is read by then
   * and stands however long the hook takes — but does on a streamed read
   * (`readStream`), where the body is still unread: a hook outlasting it fails
   * the call with a `TimeoutError` and the body is cancelled. Reading a
   * streamed body once `readStream` has returned is not bounded by it — bound
   * that with your own `AbortSignal`. What it bounds of each hook, `onError`
   * included: `RequestHooks`, "How long the call waits for a hook".
   */
  timeout?: number

  /**
   * Retry policy. `undefined` (default) means no retries. Checked when the
   * client is created: a policy with a missing or invalid field (`maxRetries`
   * not a non-negative integer, a non-finite delay…) is an
   * `InvalidArgumentError` naming that field.
   */
  retry?: RetryPolicy

  /** Logging / metrics / header injection hooks. */
  hooks?: RequestHooks
}

/**
 * Per-call overrides. All fields optional — fall back to client defaults.
 * @public
 */
export interface RequestOptions {
  /**
   * Per-call signal — combined with the client-level signal via
   * `AbortSignal.any`: either one aborts the call, a retry's pause included.
   * Anything but an `AbortSignal` or `undefined` fails the call with an
   * `InvalidArgumentError` (`argument: 'signal'`) before any request — and
   * before its timeout is started, so no timer is left holding the process.
   */
  signal?: AbortSignal
  /**
   * Override timeout. `0` = disable; `undefined` = the client's. What it
   * bounds and what it takes: `ClientOptions.timeout` — any other value fails
   * the call with an `InvalidArgumentError` (`argument: 'timeout'`) before any
   * request.
   */
  timeout?: number
  /**
   * Override retry policy. `false` = disable retries for this call;
   * `undefined` = the client's. On a call that retries, an invalid policy
   * fails it with an `InvalidArgumentError` before any request; `.raw()` and
   * `readStream` make a single attempt and ignore it.
   */
  retry?: RetryPolicy | false
}

/**
 * Retry policy with exponential backoff + optional jitter. Disabled by default.
 * @public
 */
export interface RetryPolicy {
  /** Maximum number of retries (excluding the initial attempt). */
  maxRetries: number
  /** HTTP statuses that trigger retry. Typical: `[502, 503, 504]`. */
  retryableStatuses: number[]
  /** Methods eligible for retry. Default suggestion: `['GET', 'PUT', 'DELETE', 'PATCH']` (POST is NOT retry-safe). */
  retryableMethods: ('GET' | 'PUT' | 'DELETE' | 'PATCH' | 'POST')[]
  /** Initial delay in milliseconds. */
  initialDelayMs: number
  /** Maximum cap on delay between attempts. */
  maxDelayMs: number
  /** Multiplier per attempt: 2 means 200ms → 400ms → 800ms. */
  backoffMultiplier: number
  /** `'full'` = uniform random in `[0, delay]`; `'none'` = exact delay. */
  jitter: 'full' | 'none'
}

/**
 * Ready-made {@link RetryPolicy} for the common case: 3 retries of idempotent
 * methods on transient gateway statuses (`502/503/504`), exponential backoff
 * (200 ms → 400 ms → 800 ms, capped at 5 s) with full jitter. `POST` is
 * intentionally excluded — it is not retry-safe.
 *
 * Retries stay OFF unless a policy is supplied; opt in by passing this object
 * as `ClientOptions.retry` (or per-call `RequestOptions.retry`), and spread it
 * to tweak a field: `{ ...DEFAULT_RETRY_POLICY, maxRetries: 5 }`. Deeply frozen
 * (object AND its arrays), so a direct import cannot retune the shared default
 * process-wide — spread it to customize.
 *
 * @public
 */
export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze<RetryPolicy>({
  maxRetries: 3,
  retryableStatuses: Object.freeze([502, 503, 504]) as number[],
  retryableMethods: Object.freeze(['GET', 'PUT', 'DELETE', 'PATCH']) as RetryPolicy['retryableMethods'],
  initialDelayMs: 200,
  maxDelayMs: 5_000,
  backoffMultiplier: 2,
  jitter: 'full',
})

/** Every method `RetryPolicy.retryableMethods` may hold — the compiler keeps it in step with the type. */
const RETRYABLE_METHODS: Record<RetryPolicy['retryableMethods'][number], true> = {
  GET: true,
  PUT: true,
  DELETE: true,
  PATCH: true,
  POST: true,
}
const METHOD_NAMES = Object.keys(RETRYABLE_METHODS)

/**
 * Whether `v` is an array every index of which holds an own item `ok` accepts —
 * a hole is refused, even one `Array.prototype` would fill.
 */
function everyItem(v: unknown, ok: (item: unknown) => boolean): boolean {
  if (!Array.isArray(v)) return false
  for (let i = 0; i < v.length; i++) if (!Object.hasOwn(v, i) || !ok(v[i])) return false
  return true
}

/**
 * Check a retry setting — `ClientOptions.retry`, `RequestOptions.retry`, the
 * `$metadata` download's `retry` — before any request is made under it:
 * `undefined` (the caller's default) and `false` (retries off) or a whole
 * {@link RetryPolicy}; `null` is neither.
 * Throws `InvalidArgumentError` naming the field (`<argument>.<field>`)
 * otherwise. Without it a `maxRetries` of `NaN` never stops retrying a
 * persistent `503` (`attempt >= NaN` is never true), and `retry: true` fails
 * the first retryable error with a `TypeError`.
 *
 * - `maxRetries` — a non-negative integer, at most `Number.MAX_SAFE_INTEGER`
 *   (`Infinity` included in what it refuses);
 * - `initialDelayMs`, `maxDelayMs`, `backoffMultiplier` — finite, non-negative;
 * - `retryableStatuses` — an array of integers;
 * - `retryableMethods` — an array of `GET` / `PUT` / `DELETE` / `PATCH` / `POST`
 *   (upper case: the method a request is sent with);
 * - `jitter` — `'full'` or `'none'`.
 *
 * Not public API: reached through the `/internal` subpath of this package. It
 * carries no internal-marker JSDoc tag on purpose — `stripInternal` would drop
 * it from the `.d.ts` that subpath re-exports.
 */
export function assertRetryPolicy(value: unknown, argument: string): asserts value is RetryPolicy | false | undefined {
  if (value === undefined || value === false) return
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidArgumentError(
      `${argument} must be a RetryPolicy object or false — spread a default and tweak it: { ...DEFAULT_RETRY_POLICY, maxRetries: 5 } (@1c-odata/client), or DEFAULT_METADATA_RETRY_POLICY (@1c-odata/metadata) for a $metadata download`,
      { argument, received: value },
    )
  }
  const p = value as Record<string, unknown>
  const fail = (field: string, what: string): never => {
    throw new InvalidArgumentError(`${argument}.${field} must be ${what}`, {
      argument: `${argument}.${field}`,
      received: p[field],
    })
  }
  if (!Number.isSafeInteger(p.maxRetries) || (p.maxRetries as number) < 0)
    fail('maxRetries', 'a non-negative integer (at most Number.MAX_SAFE_INTEGER)')
  for (const field of ['initialDelayMs', 'maxDelayMs', 'backoffMultiplier']) {
    const v = p[field]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) fail(field, 'a finite non-negative number')
  }
  if (!everyItem(p.retryableStatuses, (s) => Number.isInteger(s))) {
    fail('retryableStatuses', 'an array of integer HTTP statuses')
  }
  if (!everyItem(p.retryableMethods, (m) => typeof m === 'string' && Object.hasOwn(RETRYABLE_METHODS, m))) {
    fail('retryableMethods', `an array of ${METHOD_NAMES.join(' / ')}`)
  }
  if (p.jitter !== 'full' && p.jitter !== 'none') fail('jitter', `'full' or 'none'`)
}

/**
 * Check a request timeout — `ClientOptions.timeout`, `RequestOptions.timeout`,
 * the `$metadata` download's `timeout`, the CLI's `fetchTimeout` — before any
 * request is made under it: `undefined` (the caller's default) or a finite
 * non-negative number of milliseconds, `0` meaning no timeout. Throws
 * `InvalidArgumentError` naming `argument` otherwise — `null`, a string
 * (`'30s'`, `'30000'`), `NaN`, a negative number and `Infinity` included.
 * Without it the transport, which starts its timer only for a positive
 * number, took every such value for "no timeout", and a call to a base that
 * stopped answering hung for good (#352).
 *
 * Not public API: reached through the `/internal` subpath of this package. It
 * carries no internal-marker JSDoc tag on purpose — `stripInternal` would drop
 * it from the `.d.ts` that subpath re-exports.
 */
export function assertTimeout(value: unknown, argument: string): asserts value is number | undefined {
  if (value === undefined) return
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new InvalidArgumentError(
      `${argument} must be a finite non-negative number of milliseconds (0 = no timeout), or left out`,
      { argument, received: value },
    )
  }
}

/**
 * Check an abort signal — `ClientOptions.signal`, `RequestOptions.signal`, the
 * `$metadata` download's `signal` — before a request starts its timer:
 * `undefined` or an `AbortSignal`. Throws `InvalidArgumentError` naming
 * `argument` otherwise. Without it a string or a plain object reached
 * `AbortSignal.any` only after the timeout's timer had started: the call failed
 * with a `TypeError` and the timer held the process until it fired (#356).
 *
 * Not public API: reached through the transport and the client's constructor.
 */
export function assertSignal(value: unknown, argument: string): asserts value is AbortSignal | undefined {
  if (value === undefined) return
  // What the transport's `AbortSignal.any` will take: a real signal of this
  // realm — not one that only looks like it (`Object.create(AbortSignal.prototype)`),
  // whose `aborted` getter throws on it.
  if (value instanceof AbortSignal) {
    try {
      void value.aborted
      return
    } catch {
      // Refused below.
    }
  }
  throw new InvalidArgumentError(`${argument} must be an AbortSignal, or left out`, { argument, received: value })
}

/**
 * Check a `fetch` — `ClientOptions.fetch`, the transport's `fetch` — before a
 * request is made with it: `undefined` (the platform's `globalThis.fetch`) or a
 * function. Throws `InvalidArgumentError` naming `argument` otherwise, rather
 * than a `TypeError` the transport would take for a network failure.
 *
 * Not public API: reached through the transport and the client's constructor.
 */
export function assertFetch(value: unknown, argument: string): asserts value is FetchLike | undefined {
  if (value === undefined || typeof value === 'function') return
  throw new InvalidArgumentError(`${argument} must be a fetch function (url, init) => Promise<Response>, or left out`, {
    argument,
    received: value,
  })
}

/**
 * Per-mutation options. Extends RequestOptions with optimistic-concurrency
 * support.
 *
 * @public
 */
export interface MutationOptions extends RequestOptions {
  /**
   * Optimistic concurrency: when set, library issues a GET before the
   * mutation, compares `DataVersion` against this value, and throws
   * `ConcurrencyError` if they differ. The guard applies ONLY to this
   * mutation — every subsequent mutation must pass `expectVersion` again
   * if needed.
   *
   * Only for an object with `DataVersion` (a catalog, a document, …). The
   * GET reads `DataVersion` alone (`$select=DataVersion`), with the handle's
   * `withHeader()` headers, as the write goes; on a type without `DataVersion`
   * (a register record) 1С refuses that `$select`, and the call fails with
   * its `HTTPError` 400 before the write. A `DataVersion` the server answers
   * with that is not a string counts as none: `ConcurrencyError.actualVersion`
   * stays `undefined`.
   *
   * A mutation guarded this way is sent ONCE: it is never retried, whatever
   * retry policy the client or this call carries (`retry`); the version read
   * before it retries like any GET. A retry would re-send the write after a
   * pause in which another client may have changed the record, overwriting
   * that change unchecked — and checking the version again before it cannot
   * tell such a change from this write having landed before its error came
   * back. A failed write therefore reaches you as its error — an `HTTPError`
   * for a `503`, say, a `NetworkError` or `TimeoutError` where no reply came:
   * read the record afresh and decide whether to write again, with its new
   * `DataVersion`.
   *
   * The check and the write are two requests (1С ignores `If-Match`): a change
   * another client makes between them is not caught. The guard narrows that
   * window; it does not close it.
   */
  expectVersion?: string
}
