import type { Connection } from '../connection.js'
import { normalizeBaseUrl } from '../url-builder.js'

/**
 * The cache key of a base's schema: the service root and the user name — the
 * password is no part of it, so changing it keeps the schema.
 *
 * The root is the address requests go to: scheme and host in lower case and
 * the default port dropped (the URL parser's reading of them), credentials,
 * query and fragment dropped, no `/` at the end — and the path exactly as
 * written, since `/$metadata` and every entity set are appended to it as
 * written: two spellings of one path (`%D0%B1` / `б`, `%d0` / `%D0`, a `./`)
 * are two keys, a schema downloaded twice rather than one served for another
 * address. The user name is in the key because 1С is not shown to build one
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
  const written = normalizeBaseUrl(conn.baseUrl)
  const url = new URL(written)
  // The path as written: everything past the authority, up to a query or fragment.
  const path = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(written)?.[1] ?? ''
  const root = `${url.protocol}//${url.host}${path}`.replace(/\/+$/, '')
  return JSON.stringify([root, conn.auth.username])
}
