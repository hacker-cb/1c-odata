/**
 * Keeping the credentials a request carried out of the errors it ends with.
 *
 * A server or a proxy in front of 1С may echo the request back in its error
 * page — the `Authorization` header among it — and the transport would hand
 * that text on in `HTTPError.message` / `.rawBody` / `.odata`, or in a
 * `NetworkError`'s message, where a logger prints it. What it scrubs is read
 * off the request itself — every `Authorization` value the client asked for and
 * the one sent after `beforeRequest`, a value joined from several (`a, b`) taken
 * part by part too:
 *
 * - the header value whole (`Basic dXNlcjpwYXNz`);
 * - the credentials after the scheme (`dXNlcjpwYXNz`);
 * - for `Basic`, what they decode to: `user:password` (where the password is
 *   not empty), and the password alone where it is at least
 *   {@link MIN_SECRET} characters long — a shorter one (`1`, `123`) would
 *   replace ordinary text all over the message.
 *
 * Each is replaced by {@link REDACTED}, as written and in the spellings a body
 * commonly gives it ({@link spellings}): `/` escaped as `\/`; `"` and `\`
 * escaped as `JSON.stringify` does; JSON `\uXXXX` escapes of non-ASCII and
 * HTML-sensitive characters; HTML named (`&#39;` or `&apos;` for `'`) or
 * numeric entities. A spelling mixing these forms is not recognised. The user name
 * alone is no secret and stays. Nothing else is touched: other headers, the
 * request URL (the client never puts credentials there — `assertServiceRoot`
 * refuses them; a URL a `beforeRequest` hook sets is the hook's), an error's
 * `cause` from the platform.
 */

/** What stands in an error's text where a credential was. */
export const REDACTED = '[redacted]'

/** The shortest password replaced on its own (see the module comment). */
const MIN_SECRET = 4

/** A function scrubbing a request's credentials out of a text. */
export type Scrub = (text: string) => string

/** The identity: nothing to scrub. */
export const noScrub: Scrub = (text) => text

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** The secrets one `Authorization` value holds. */
function secretsOf(value: string): string[] {
  const out = new Set<string>()
  const header = value.trim()
  if (header === '') return []
  out.add(header)
  const space = header.search(/\s/)
  if (space > 0) {
    const scheme = header.slice(0, space)
    const token = header.slice(space).trim()
    // Whatever its length: the threshold is the standalone password's alone.
    if (token !== '') out.add(token)
    if (scheme.toLowerCase() === 'basic' && BASE64.test(token)) {
      const decoded = Buffer.from(token, 'base64').toString('utf8')
      const colon = decoded.indexOf(':')
      const password = colon >= 0 ? decoded.slice(colon + 1) : ''
      if (password !== '') out.add(decoded)
      if (password.length >= MIN_SECRET) out.add(password)
    }
  }
  return [...out]
}

const HTML_NAMED: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Characters a JSON encoder escaping for HTML (System.Text.Json's default) writes as `\uXXXX`, besides non-ASCII. */
const JSON_ESCAPED = /[^\x20-\x7e]|[<>&'"+`\\/]/g

/** Characters an HTML encoder writes as a numeric entity, besides non-ASCII. */
const HTML_ESCAPED = /[^\x20-\x7e]|[&<>"'/]/gu

const hex4 = (c: string, upper: boolean): string => {
  const h = c.charCodeAt(0).toString(16).padStart(4, '0')
  return upper ? h.toUpperCase() : h
}

/**
 * `secret` as written, and as a JSON or an HTML body commonly spells it: `/`
 * as `\/`; as `JSON.stringify` writes it (`"`, `\`, control characters
 * escaped); every non-ASCII or HTML-sensitive character as `\uXXXX` (upper-
 * or lower-case hex); `& < > " '` as named entities (`'` as `&#39;` or
 * `&apos;`); every non-ASCII character and `& < > " ' /` as `&#xHH;` (either
 * case) or `&#NN;`.
 */
function spellings(secret: string): string[] {
  const codePoint = (c: string): number => c.codePointAt(0) ?? 0
  return [
    secret,
    secret.replaceAll('/', '\\/'),
    JSON.stringify(secret).slice(1, -1),
    secret.replace(JSON_ESCAPED, (c) => `\\u${hex4(c, true)}`),
    secret.replace(JSON_ESCAPED, (c) => `\\u${hex4(c, false)}`),
    secret.replace(/[&<>"']/g, (c) => HTML_NAMED[c] ?? c),
    secret.replace(/[&<>"']/g, (c) => (c === "'" ? '&apos;' : (HTML_NAMED[c] ?? c))),
    secret.replace(HTML_ESCAPED, (c) => `&#x${codePoint(c).toString(16).toUpperCase()};`),
    secret.replace(HTML_ESCAPED, (c) => `&#x${codePoint(c).toString(16)};`),
    secret.replace(HTML_ESCAPED, (c) => `&#${codePoint(c)};`),
  ]
}

/** `s` with every regular-expression metacharacter escaped. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
}

/**
 * The scrub for the `Authorization` values a request carried — {@link noScrub}
 * where it carried none. A value joined from several (`Headers` joins repeated
 * ones with `, `) is taken whole and part by part. One pass over the text, the
 * longest secret matching at a place winning, so a marker never lands inside
 * another. Built on first use: a request that ends in no error pays for
 * nothing but holding the values.
 */
export function credentialScrub(authorizations: readonly string[]): Scrub {
  const unique = [...new Set(authorizations)]
  if (unique.every((v) => v.trim() === '')) return noScrub
  let pattern: RegExp | undefined
  return (text) => {
    if (pattern === undefined) {
      const values = unique.flatMap((v) => (v.includes(',') ? [v, ...v.split(',')] : [v]))
      const secrets = [...new Set(values.flatMap(secretsOf).flatMap(spellings))].sort((a, b) => b.length - a.length)
      pattern = new RegExp(secrets.map(escapeRegExp).join('|'), 'g')
    }
    return text.replace(pattern, REDACTED)
  }
}
