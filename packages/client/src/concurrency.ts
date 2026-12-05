// packages/client/src/concurrency.ts

import type { TransportClient } from './client/contract.js'
import type { MutationOptions, RequestOptions } from './client/options.js'
import { ConcurrencyError, ParseError, SchemaGapError, SchemaMismatchError } from './errors.js'
import { noScrub } from './http/secrets.js'
import { parseOptsFor, parseV3Single } from './parser.js'
import { requireSetSchema } from './query/schema-check.js'
import { schemaFingerprint } from './schema/fingerprint.js'
import { buildV3KeyUrl, type EntityKey } from './url-builder.js'
import type { MetadataIndex } from './validate.js'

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
 * The GET goes as the write does (#331): with the handle's `withHeader()`
 * headers (`extraHeaders`) — another `Authorization`, say, under which the
 * write is allowed and the client's own is not — and reads `DataVersion` alone
 * (`$select`), never the entity's ValueStorage data. On a type without
 * `DataVersion` (a register record) 1С answers that `$select` with 400, which
 * reaches the caller as its `HTTPError`. A `DataVersion` that is not a string
 * (`null`) counts as none: the error carries no `actualVersion`.
 *
 * `index` is the schema of the write it guards — the snapshot that write's
 * body and URL were built by (#369): the check is built, and its reply read,
 * by it too, a refresh landing meanwhile notwithstanding.
 *
 * @internal
 */
export async function assertExpectedVersion(
  client: TransportClient,
  entitySet: string,
  key: EntityKey,
  expected: string,
  opts: RequestOptions,
  extraHeaders: Record<string, string> = {},
  index: MetadataIndex = client.metadataIndex,
): Promise<void> {
  const url = buildV3KeyUrl(
    client.baseUrl,
    entitySet,
    key,
    client.serverTimezone,
    requireSetSchema(index, entitySet).schema,
    undefined,
    ['DataVersion'],
  )
  const raw = await client.transportGet(url, opts, undefined, extraHeaders)
  let fresh: { DataVersion?: unknown }
  try {
    fresh = parseV3Single<{ DataVersion?: unknown }>(
      raw.body,
      parseOptsFor(
        { serverTimezone: client.serverTimezone, metadataIndex: index, shape: client.shape },
        entitySet,
        raw.scrub,
      ),
    )
  } catch (e) {
    // A reply departing from the write's snapshot is read by no other (#370): the write is not sent. A value only of
    // another form is a corrupt one, as it stands.
    if (!(e instanceof SchemaGapError)) throw e
    if (e.soft) throw new ParseError(e.message)
    throw new SchemaMismatchError(
      `${e.message} — the expectVersion check is read by the schema the write was built by; the write was not sent`,
      { entitySet, fields: e.fields, fingerprint: schemaFingerprint(index).index },
    )
  }
  const actual = typeof fresh.DataVersion === 'string' ? fresh.DataVersion : undefined
  if (actual !== expected) {
    // What the reply sent is quoted scrubbed (#364), as an HTTPError's body is.
    const scrub = raw.scrub ?? noScrub
    const got = actual !== undefined ? scrub(actual) : undefined
    const detail = `expectVersion mismatch: got DataVersion=${got !== undefined ? JSON.stringify(got) : JSON.stringify(fresh.DataVersion)}, expected ${JSON.stringify(expected)}`
    throw new ConcurrencyError(`HTTP 412 Precondition Failed: ${detail}`, {
      status: 412,
      statusText: 'Precondition Failed',
      errorFormat: 'none',
      request: { method: 'GET', url },
      expectedVersion: expected,
      ...(got !== undefined ? { actualVersion: got } : {}),
    })
  }
}

/**
 * The `expectVersion` check of one write, and the options the write then goes
 * out with (#319): one attempt, `retry: false` over whatever policy the client
 * or the call carries, as `MutationOptions.expectVersion` requires (its JSDoc
 * says why). The check's own GET goes with `opts` as they are and the write's
 * `extraHeaders`, and retries like any read. The write
 * goes with what it took before: the call's own fields, and its `signal` read
 * by name as the transport reads it (an accessor on a prototype included).
 *
 * Only for a call with `expectVersion` set; one without sends its write with
 * `opts` as they are, and never awaits this — the write's headers and body are
 * read in the same tick as before. `index` — the write's schema snapshot, as
 * `assertExpectedVersion` takes it.
 *
 * @internal
 */
export async function guardWrite(
  client: TransportClient,
  entitySet: string,
  key: EntityKey,
  expected: string,
  opts: MutationOptions,
  extraHeaders: Record<string, string> = {},
  index: MetadataIndex = client.metadataIndex,
): Promise<RequestOptions> {
  // What the write took before, less its retry: the call's own fields, and its signal read by name as the
  // transport reads it (an accessor on a prototype included) — read before the check, so an options object the
  // caller reuses for another call while it runs cannot hand this write that call's signal.
  const { expectVersion: _expected, ...own } = opts
  const signal = opts.signal
  await assertExpectedVersion(client, entitySet, key, expected, opts, extraHeaders, index)
  return { ...own, ...(signal !== undefined ? { signal } : {}), retry: false }
}
