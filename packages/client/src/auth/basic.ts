import { InvalidArgumentError } from '../errors.js'

/**
 * Auth strategies supported by core. Currently only `basic`; OAuth/cookie
 * deferred (see spec §8 «вне MVP»).
 * @public
 */
export type AuthOptions = BasicAuthOptions

/**
 * Resolved Basic auth — the value is the Authorization header to inject on
 * every request. Construct via `BasicAuth({ username, password })`.
 * @public
 */
export interface BasicAuthOptions {
  readonly scheme: 'basic'
  readonly header: string
}

/**
 * Build a `BasicAuthOptions` from credentials. The header is materialized once;
 * passwords never appear in logs unless a hook explicitly inspects `.header`.
 *
 * Throws `InvalidArgumentError` when `username` or `password` is not a
 * string, and (`argument: 'username'`) when `username` holds a `:` — Basic auth sends `username:password`, and the server splits
 * it at the first `:` (RFC 7617), so such a user could never sign in.
 * @public
 */
export function BasicAuth(creds: { username: string; password: string }): BasicAuthOptions {
  if (!creds || typeof creds !== 'object') {
    throw new InvalidArgumentError('BasicAuth takes { username, password } as strings', { argument: 'creds' })
  }
  // Read once: the value checked is the value encoded.
  const { username, password } = creds
  if (typeof username !== 'string' || typeof password !== 'string') {
    throw new InvalidArgumentError('BasicAuth takes { username, password } as strings', {
      argument: typeof username !== 'string' ? 'username' : 'password',
    })
  }
  assertBasicUsername(username, 'username')
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
  return { scheme: 'basic', header: `Basic ${encoded}` }
}

/**
 * Refuse a user name Basic auth cannot carry: one holding a `:`. The header
 * is `base64(username:password)` and the server splits it at the first `:`
 * (RFC 7617, user-id) — the request would fail with a 401 that names nothing.
 * A non-string passes: the callers check the type themselves, with their own
 * message. The name stays out of the error; `label` names the field in it
 * (`argument` by default).
 *
 * Not public API: reached through the `/internal` subpath of this package —
 * the one rule for `BasicAuth`, `connectionAuth`, `validateConnection`,
 * `parseConnectionUrl` and the MCP server's login changes.
 */
export function assertBasicUsername(username: unknown, argument: string, label = argument): void {
  if (typeof username === 'string' && username.includes(':')) {
    throw new InvalidArgumentError(
      `${label} must not contain ":" — Basic auth sends username:password and the server splits it at the first ":" (RFC 7617), so the request would fail with 401`,
      { argument },
    )
  }
}

/**
 * The header an `AuthOptions` carries, checked once and returned — the value
 * to send: a string, and a valid header field value (visible ASCII, space,
 * tab, bytes past 0x7f — RFC 9110 §5.5). A bare `{ username, password }` (a
 * `parseConnectionUrl` result) has no `header` and would send
 * `Authorization: undefined`; a header with a CR, LF or another control
 * character would fail in the transport with an error quoting it — the
 * credentials (#345). The header stays out of the error.
 *
 * Not public API: reached through the `/internal` subpath of this package —
 * the one rule for the `ODataV3Client` constructor and `fetchMetadataXml`.
 */
export function assertAuthHeader(auth: unknown, argument: string): string {
  const header: unknown = auth !== null && typeof auth === 'object' ? (auth as { header?: unknown }).header : undefined
  if (typeof header !== 'string' || header === '') {
    throw new InvalidArgumentError(
      `${argument} is required — a built header: BasicAuth({ username, password }), or clientOptionsFromConnection(conn)`,
      { argument },
    )
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(header)) {
    throw new InvalidArgumentError(
      `${argument}.header holds a control character (a line break?) — no valid header value; build it with BasicAuth({ username, password })`,
      { argument },
    )
  }
  return header
}
