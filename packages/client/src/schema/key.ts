import type { Connection } from '../connection.js'
import { normalizeBaseUrl } from '../url-builder.js'

/**
 * The cache key of a base's schema: the service root and the user name — the
 * password is no part of it, so changing it keeps the schema.
 *
 * The root is the address requests go to: `/$metadata` is appended to the
 * root as written, and the result read by the URL parser, as `fetch` reads it
 * — scheme and host in lower case, the default port dropped, the path as that
 * parser leaves it (a Cyrillic name percent-encoded, a backslash a `/`, a
 * `./` resolved), credentials, query and fragment dropped. Two roots that
 * send to one address share a key; two that send to different ones never
 * do. The user name is in the key because 1С is not shown to build one
 * `$metadata` for every user of a base: its documentation sets the
 * composition of the OData interface base-wide, and says nothing of
 * filtering it by rights. Until that is shown, the schemas of two users are
 * never shared.
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`. The root is
 * read as given — check it first (`validateConnection`); one the URL parser
 * cannot read throws its `TypeError`.
 */
export function schemaKey(conn: Pick<Connection, 'baseUrl'> & { auth: { username: string } }): string {
  const suffix = '/$metadata'
  const url = new URL(`${normalizeBaseUrl(conn.baseUrl)}${suffix}`)
  const path = url.pathname.endsWith(suffix) ? url.pathname.slice(0, -suffix.length) : url.pathname
  return JSON.stringify([`${url.protocol}//${url.host}${path}`, conn.auth.username])
}
