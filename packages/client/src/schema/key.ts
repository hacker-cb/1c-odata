import type { Connection } from '../connection.js'
import { normalizeBaseUrl } from '../url-builder.js'

/**
 * The cache key of a base's schema: the service root and the user name — the
 * password is no part of it, so changing it keeps the schema.
 *
 * The root is normalized as the URL parser reads it: scheme and host in lower
 * case, the default port dropped, the path percent-encoded one way (a Cyrillic
 * base name written either way is one root), credentials, query and fragment
 * dropped, no `/` at the end. The user name is in the key because 1С is not
 * shown to build one `$metadata` for every user of a base: its documentation
 * sets the composition of the OData interface base-wide, and says nothing of
 * filtering it by rights. Until that is shown, the schemas of two users are
 * never shared.
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`. The root is
 * read as given — check it first (`validateConnection`); one the URL parser
 * cannot read throws its `TypeError`.
 */
export function schemaKey(conn: Pick<Connection, 'baseUrl'> & { auth: { username: string } }): string {
  const url = new URL(normalizeBaseUrl(conn.baseUrl))
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  const root = url.href.replace(/\/+$/, '')
  return JSON.stringify([root, conn.auth.username])
}
