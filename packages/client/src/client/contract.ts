import type { DataShape } from '../connection.js'
import type { Scrub } from '../http/secrets.js'
import type { MetadataIndex } from '../validate.js'
import type { RequestOptions } from './options.js'

/**
 * Narrow capability surface of an OData client used by helpers like
 * `concurrency.ts`, `value-storage.ts`, and any other module that performs
 * raw transport calls. Decouples helpers from the concrete `ODataV3Client`
 * class so they can be tested with minimal mocks and so the helper layer
 * does not become a circular dependency partner of the client class.
 *
 * Subset deliberately omitted (not used by current helpers): `transportPost`,
 * `transportPut`, `transportDelete`, `transportFetch`. Add as needed.
 *
 * @internal
 */
export interface TransportClient {
  readonly baseUrl: string
  readonly serverTimezone: string
  /** The schema a reply the helper reads is parsed by. */
  readonly metadataIndex: MetadataIndex
  /** The client's data shape; `undefined` — `DEFAULT_SHAPE`. */
  readonly shape?: DataShape | undefined
  transportGet(
    url: string,
    callOpts: RequestOptions,
    accept?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<{ body: string; status: number; scrub?: Scrub | undefined }>
  transportPatch(
    url: string,
    body: unknown,
    callOpts: RequestOptions,
    entitySet: string,
    extraHeaders?: Record<string, string>,
  ): Promise<{ body: string; status: number; scrub?: Scrub | undefined }>
  transportStream(url: string, callOpts: RequestOptions): Promise<Response>
}
