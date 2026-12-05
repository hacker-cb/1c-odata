import { createClient, DEFAULT_RETRY_POLICY, parseConnectionUrl } from '@1c-odata/client'

/**
 * The whole "setup": one env var, no config file, no generated files.
 * `createClient` loads the base's schema through the process-wide
 * `defaultSchemaSource` — on the first call it downloads `$metadata` (10+ MB
 * on real bases: give it a few seconds), builds the runtime MetadataIndex and
 * keeps it — and returns a ready client with full DateTime/Int64/ValueStorage
 * handling.
 *
 * Client retries are off until a policy is given. `DEFAULT_RETRY_POLICY`
 * repeats a GET that failed on the network (connection reset, DNS) or with a
 * gateway's 502/503/504, up to 3 times with short pauses; `timeout` ends a
 * request the base stopped answering — a `TimeoutError`, not retried: the base
 * may still be working on it. The `$metadata` download retries by default
 * (`DEFAULT_METADATA_RETRY_POLICY`), with a timeout of its own (120 s).
 */
export async function connect() {
  const url = process.env.ONEC_EXAMPLE_DYNAMIC_URL
  if (!url) throw new Error('Set ONEC_EXAMPLE_DYNAMIC_URL (format: http://user:password@host/path)')

  return createClient(
    {
      ...parseConnectionUrl(url),
      serverTimezone: 'Europe/Moscow',
    },
    { retry: DEFAULT_RETRY_POLICY, timeout: 60_000 },
  )
}
