/**
 * Keeping the credentials a request carried out of the errors it ends with.
 *
 * A server or a proxy in front of 1С may echo the request back in its error
 * page — the `Authorization` header among it — and the transport would hand
 * that text on in `HTTPError.message` / `.rawBody` / `.odata`, or in a
 * `NetworkError`'s message, where a logger prints it. What it scrubs is read
 * off the request itself, the header as it was sent (after `beforeRequest`):
 *
 * - the header value whole (`Basic dXNlcjpwYXNz`);
 * - the credentials after the scheme (`dXNlcjpwYXNz`);
 * - for `Basic`, what they decode to: `user:password`, and the password alone
 *   where it is at least {@link MIN_SECRET} characters long — a shorter one
 *   (`1`, `123`) would replace ordinary text all over the message.
 *
 * Each is replaced by {@link REDACTED}, as written and as a body may spell
 * it: with `/` escaped (`\/`, JSON) and with `& < > " '` as HTML entities. The user name alone is no secret and
 * stays. Nothing else is touched: other headers, the request URL (which never
 * carries credentials — `assertServiceRoot` refuses them), an error's `cause`.
 */

/** What stands in an error's text where a credential was. */
export const REDACTED = '[redacted]'

/** The shortest secret replaced on its own (see the module comment). */
const MIN_SECRET = 4

/** A function scrubbing a request's credentials out of a text. */
export type Scrub = (text: string) => string

/** The identity: nothing to scrub. */
export const noScrub: Scrub = (text) => text

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** The secrets one `Authorization` value holds, longest first. */
function secretsOf(value: string): string[] {
  const out = new Set<string>()
  const header = value.trim()
  if (header === '') return []
  out.add(header)
  const space = header.search(/\s/)
  if (space > 0) {
    const scheme = header.slice(0, space)
    const token = header.slice(space).trim()
    if (token.length >= MIN_SECRET) out.add(token)
    if (scheme.toLowerCase() === 'basic' && BASE64.test(token)) {
      const decoded = Buffer.from(token, 'base64').toString('utf8')
      const colon = decoded.indexOf(':')
      if (colon >= 0) {
        if (decoded.length >= MIN_SECRET) out.add(decoded)
        const password = decoded.slice(colon + 1)
        if (password.length >= MIN_SECRET) out.add(password)
      }
    }
  }
  return [...out]
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** `secret` as written, and as a JSON or an HTML body may spell it. */
function spellings(secret: string): string[] {
  return [secret, secret.replaceAll('/', '\\/'), secret.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c] ?? c)]
}

/** `s` with every regular-expression metacharacter escaped. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
}

/**
 * The scrub for the `Authorization` values a request carried — {@link noScrub}
 * where it carried none. One pass over the text, the longest secret matching
 * at a place winning, so a marker never lands inside another.
 */
export function credentialScrub(authorizations: readonly string[]): Scrub {
  const secrets = [...new Set(authorizations.flatMap(secretsOf).flatMap(spellings))].sort((a, b) => b.length - a.length)
  if (secrets.length === 0) return noScrub
  const pattern = new RegExp(secrets.map(escapeRegExp).join('|'), 'g')
  return (text) => text.replace(pattern, REDACTED)
}
