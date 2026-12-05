import { assertFetch, assertRetryPolicy, assertSignal, assertTimeout } from '../client/options.js'
import { bindClientSchema, ODataV3Client, type ODataV3ClientOptions } from '../client/v3-client.js'
import { assertConnection, type Connection, pinConnection } from '../connection.js'
import { InvalidArgumentError } from '../errors.js'
import type { ODataV3FunctionsBase } from '../functions.js'
import { clientOptionsFromConnection } from '../runtime.js'
import { defaultSchemaSource, SchemaSource } from './source.js'

/**
 * Options for {@link createClient}: the client's own — request timeout,
 * retry policy, hooks, umbrella abort signal, `fetch`, write validation — and
 * the schema source.
 *
 * The `$metadata` download takes its timeout and retries from the source
 * (`SchemaSourceOptions`), not from here: `timeout` and `retry` are the
 * client's, and its retries stay off until a policy is given.
 *
 * @public
 */
export interface CreateClientOptions
  extends Pick<ODataV3ClientOptions, 'timeout' | 'retry' | 'hooks' | 'signal' | 'fetch' | 'validateOnWrite'> {
  /** Where the schema comes from. Default: {@link defaultSchemaSource}, one per process. */
  schemaSource?: SchemaSource
}

/**
 * A client of a 1С base with its schema: the schema from the source — from
 * memory, a store, or downloaded from `$metadata` on the base's first call —
 * then an `ODataV3Client` with it: DateTime / Int64 / ValueStorage handling
 * and optional write validation.
 *
 * Everything is checked before the schema is fetched: the connection (as
 * `validateConnection` checks it, an empty password allowed), `timeout`,
 * `retry`, `signal` and `fetch`. The `signal` stops this call's wait for the
 * schema — the download itself is shared and goes on, for other callers and
 * the cache — and becomes the client's umbrella signal; already aborted,
 * nothing starts. The `fetch` is the client's, and the schema's download's
 * where this call starts one.
 *
 * The options of `createDynamicClient` it replaced are refused rather than
 * ignored: `client` (its options are top-level here) and `filter` (removed)
 * throw an `InvalidArgumentError` naming them.
 *
 * `TFunctions` defaults to the open-ended `ODataV3FunctionsBase`; pass an
 * interface of your own to get typed `client.functions.<Set>.<Func>()` calls.
 *
 * @example
 * ```ts
 * import { createClient } from '@1c-odata/client'
 *
 * const client = await createClient({
 *   baseUrl: 'http://1c.example.com/base/odata/standard.odata',
 *   auth: { username: 'user', password: 'pass' },
 *   serverTimezone: 'Europe/Moscow',
 * })
 * const { value } = await client.query('Catalog_Валюты').top(5).get()
 * ```
 *
 * @public
 */
export async function createClient<TFunctions = ODataV3FunctionsBase>(
  conn: Connection,
  opts: CreateClientOptions = {},
): Promise<ODataV3Client<TFunctions>> {
  if (opts === null || typeof opts !== 'object') {
    throw new InvalidArgumentError('createClient options must be an object', { argument: 'opts', received: opts })
  }
  // Pick the client's options by name: an object carrying more keys (structural typing) must not
  // override the connection's baseUrl / auth / serverTimezone.
  const { timeout, retry, hooks, signal, fetch, validateOnWrite, schemaSource = defaultSchemaSource } = opts
  // `createDynamicClient`'s options, passed by code moving to this function — past TypeScript's
  // excess-property check (untyped code, an object in a variable) they would be dropped without a word.
  for (const gone of ['client', 'filter'] as const) {
    if ((opts as Record<string, unknown>)[gone] !== undefined) {
      throw new InvalidArgumentError(
        gone === 'client'
          ? "client is createDynamicClient's option: pass timeout / retry / hooks / signal at the top level, and the $metadata download's timeout / retry to a SchemaSource"
          : 'filter was removed in 0.14: the index is always built from the whole EDMX — drop the option',
        { argument: gone },
      )
    }
  }
  // One reading of the connection, checked whole — the zone the client needs among it — before the
  // schema is fetched, and used for the schema and the client both.
  const pinned = pinConnection(conn)
  assertConnection(pinned, { allowEmptyPassword: true, checkTimezone: true })
  assertRetryPolicy(retry, 'retry')
  assertTimeout(timeout, 'timeout')
  assertSignal(signal, 'signal')
  assertFetch(fetch, 'fetch')
  if (!(schemaSource instanceof SchemaSource)) {
    throw new InvalidArgumentError('schemaSource must be a SchemaSource', { argument: 'schemaSource' })
  }
  signal?.throwIfAborted()
  const schema = await schemaSource.get(pinned, {
    ...(signal !== undefined ? { signal } : {}),
    ...(fetch !== undefined ? { fetch } : {}),
  })
  const client = new ODataV3Client<TFunctions>({
    ...clientOptionsFromConnection(pinned),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(hooks !== undefined ? { hooks } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(fetch !== undefined ? { fetch } : {}),
    ...(validateOnWrite !== undefined ? { validateOnWrite } : {}),
    metadataIndex: schema.index,
  })
  // Bound to the source: the client reads the source's snapshot at each call, and a new one reaches it so.
  bindClientSchema(client as ODataV3Client<unknown>, schemaSource, pinned, schema)
  return client
}
