// packages/client/src/concurrency.ts

import type { TransportClient } from './client/contract.js'
import type { MutationOptions, RequestOptions } from './client/options.js'
import { ConcurrencyError } from './errors.js'
import { parseV3Single } from './parser.js'
import { buildV3KeyUrl, type EntityKey } from './url-builder.js'

/**
 * Pre-mutation concurrency guard. Issues a GET against the entity, compares
 * `DataVersion`, and throws `ConcurrencyError` if it differs from the expected
 * value. Called by `V3EntityHandle` mutation methods when `MutationOptions.expectVersion`
 * is set.
 *
 * Spec §2.5: 1С silently ignores the `If-Match` header, so optimistic
 * concurrency must be enforced client-side. We synthesise a 412-shaped
 * `ConcurrencyError` even though no HTTP call actually returned 412 — hence
 * `errorFormat: 'none'` and no `odata` envelope (there was no server response);
 * `request` points at the guard's own GET.
 *
 * @internal
 */
export async function assertExpectedVersion(
  client: TransportClient,
  entitySet: string,
  key: EntityKey,
  expected: string,
  opts: RequestOptions,
): Promise<void> {
  const url = buildV3KeyUrl(client.baseUrl, entitySet, key, client.serverTimezone)
  const raw = await client.transportGet(url, opts)
  const fresh = parseV3Single<{ DataVersion?: string }>(raw.body, { serverTimezone: client.serverTimezone })
  if (fresh.DataVersion !== expected) {
    const detail = `expectVersion mismatch: got DataVersion=${JSON.stringify(fresh.DataVersion)}, expected ${JSON.stringify(expected)}`
    throw new ConcurrencyError(`HTTP 412 Precondition Failed: ${detail}`, {
      status: 412,
      statusText: 'Precondition Failed',
      errorFormat: 'none',
      request: { method: 'GET', url },
      expectedVersion: expected,
      ...(fresh.DataVersion !== undefined ? { actualVersion: fresh.DataVersion } : {}),
    })
  }
}

/**
 * The `expectVersion` check of one write, and the options the write then goes
 * out with (#319): one attempt, `retry: false` over whatever policy the client
 * or the call carries, as `MutationOptions.expectVersion` requires (its JSDoc
 * says why). The check's own GET goes with `opts` as they are and retries like
 * any read. The write
 * goes with what it took before: the call's own fields, and its `signal` read
 * by name as the transport reads it (an accessor on a prototype included).
 *
 * Only for a call with `expectVersion` set; one without sends its write with
 * `opts` as they are, and never awaits this — the write's headers and body are
 * read in the same tick as before.
 *
 * @internal
 */
export async function guardWrite(
  client: TransportClient,
  entitySet: string,
  key: EntityKey,
  expected: string,
  opts: MutationOptions,
): Promise<RequestOptions> {
  await assertExpectedVersion(client, entitySet, key, expected, opts)
  // What the write took before, less its retry: the call's own fields, and its signal read by name as the
  // transport reads it (an accessor on a prototype included).
  const { expectVersion: _expected, ...own } = opts
  const signal = opts.signal
  return { ...own, ...(signal !== undefined ? { signal } : {}), retry: false }
}
