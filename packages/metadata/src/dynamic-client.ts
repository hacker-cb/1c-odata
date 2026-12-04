import {
  type ClientOptions,
  type Connection,
  clientOptionsFromConnection,
  ODataV3Client,
  type ODataV3FunctionsBase,
} from '@1c-odata/client'
import { assertConnection, assertRetryPolicy, assertTimeout, pinConnection } from '@1c-odata/client/internal'
import { type FetchMetadataIndexOptions, fetchMetadataIndex } from './fetch.js'

/**
 * Options for {@link createDynamicClient}.
 *
 * @public
 */
export interface CreateDynamicClientOptions extends FetchMetadataIndexOptions {
  /**
   * Validate write payloads against the fetched schema BEFORE issuing HTTP
   * requests. Default: `false` — same as `ODataV3Client`.
   */
  validateOnWrite?: boolean
  /**
   * Runtime client options applied on top of
   * `clientOptionsFromConnection(conn)` — request timeout, retry policy,
   * hooks, umbrella abort signal.
   *
   * NB: the top-level `signal` (from `FetchMetadataIndexOptions`) aborts the
   * `$metadata` download AND becomes the returned client's umbrella signal,
   * so one signal cancels everything. Set `client.signal` to use a different
   * umbrella signal for the client phase.
   *
   * The top-level `retry` and `timeout` apply to the `$metadata` download only
   * (retries on by default there); `client.retry` and `client.timeout` apply to
   * the returned client's requests — neither inherits the other, so the client
   * keeps its own default of no retries unless `client.retry` is set.
   */
  client?: Pick<ClientOptions, 'timeout' | 'retry' | 'hooks' | 'signal'>
}

/**
 * Connect to ANY 1С base at runtime: download `$metadata`, build a
 * {@link MetadataIndex | runtime MetadataIndex}, and return a ready
 * `ODataV3Client` — full date / Int64 / ValueStorage handling and optional
 * write validation, no codegen involved.
 *
 * The schema fetch happens once, at construction. For multi-tenant servers
 * cache the index instead: `fetchMetadataIndex` + `JSON.stringify` to your
 * cache, `parseMetadataIndex` (from `@1c-odata/client`) + `new
 * ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex })` to
 * revive.
 *
 * `TFunctions` defaults to the open-ended `ODataV3FunctionsBase`; pass a
 * codegen-emitted `Functions` interface to get typed
 * `client.functions.<Set>.<Func>()` calls when one exists.
 *
 * @example
 * ```ts
 * import { createDynamicClient } from '@1c-odata/metadata'
 *
 * const client = await createDynamicClient(
 *   {
 *     baseUrl: 'http://1c.example.com/base/odata/standard.odata',
 *     auth: { username: 'user', password: 'pass' },
 *     serverTimezone: 'Europe/Moscow',
 *   },
 *   { validateOnWrite: true },
 * )
 * const { value } = await client.query('Catalog_Валюты').top(5).get()
 * ```
 *
 * @public
 */
export async function createDynamicClient<TFunctions = ODataV3FunctionsBase>(
  conn: Connection,
  opts: CreateDynamicClientOptions = {},
): Promise<ODataV3Client<TFunctions>> {
  const { validateOnWrite, client, ...fetchOpts } = opts
  // Pick the allowed client options explicitly — a blind spread of an object
  // that happens to carry extra keys (structural typing) must not be able to
  // override the connection's baseUrl / auth / serverTimezone.
  const { timeout, retry, hooks, signal } = client ?? {}
  // A policy the client's constructor would refuse, refused before the
  // `$metadata` download — up to `1 + maxRetries` attempts of a 10+ MB body —
  // and named as it was given: `client.retry`, not the constructor's
  // `opts.retry` (#320). So is the connection — the root, `auth` and the
  // `serverTimezone` the client needs, which `fetchMetadataIndex` does not
  // check: a bad zone failed the client's constructor after the download (#333).
  // One reading of the connection — checked, then used for the download and
  // the client both: one changed during the download would otherwise pair the
  // index of one base or shape with a client of another (#345).
  const pinned = pinConnection(conn)
  assertConnection(pinned, { allowEmptyPassword: true, checkTimezone: true })
  assertRetryPolicy(retry, 'client.retry')
  // The client's timeout too, named as given: the constructor would refuse it
  // only after the download, as `opts.timeout` (#352).
  assertTimeout(timeout, 'client.timeout')
  const metadataIndex = await fetchMetadataIndex(pinned, fetchOpts)
  // One-signal ergonomics: the top-level signal cancelled the download and
  // also becomes the client umbrella unless client.signal overrides it.
  const umbrellaSignal = signal ?? fetchOpts.signal
  return new ODataV3Client<TFunctions>({
    ...clientOptionsFromConnection(pinned),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(hooks !== undefined ? { hooks } : {}),
    ...(umbrellaSignal !== undefined ? { signal: umbrellaSignal } : {}),
    metadataIndex,
    ...(validateOnWrite !== undefined ? { validateOnWrite } : {}),
  })
}
