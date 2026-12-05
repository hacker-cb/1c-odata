import type { ODataV3ClientOptions } from './client/v3-client.js'
import { type Connection, connectionAuth } from './connection.js'

/**
 * Convert a project-level `Connection` into runtime `ODataV3ClientOptions` —
 * all of them but the schema, which the caller adds (`metadataIndex`;
 * `createClient` loads it). Pure pass-through — does not read env, does not
 * parse URLs. The connection's `shape` becomes the client's.
 *
 * `serverTimezone` is guaranteed by the `Connection` type contract (required).
 *
 * @example
 * ```ts
 * const client = new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex })
 * ```
 *
 * @public
 */
export function clientOptionsFromConnection(conn: Connection): Omit<ODataV3ClientOptions, 'metadataIndex'> {
  return {
    baseUrl: conn.baseUrl,
    serverTimezone: conn.serverTimezone,
    auth: connectionAuth(conn),
    ...(conn.shape !== undefined ? { shape: conn.shape } : {}),
  }
}
