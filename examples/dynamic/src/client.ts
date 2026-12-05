import {
  createClient,
  DEFAULT_METADATA_RETRY_POLICY,
  DEFAULT_RETRY_POLICY,
  parseConnectionUrl,
  SchemaSource,
} from '@1c-odata/client'

/** The exit code of a demo that failed on a stall of the base (a timeout, a dropped connection): run it again. */
export const STALLED_EXIT_CODE = 75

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
 * may still be working on it.
 *
 * The schema comes from a `SchemaSource` of the demo's own rather than the
 * process-wide default: its `$metadata` download gets 90 s an attempt and
 * one retry (a 502/503 or a dropped connection), where the default — 120 s,
 * 3 retries — suits a long-running process; a short script such as this one
 * fails sooner instead, and is simply run again (`STALLED_EXIT_CODE`).
 */
export async function connect() {
  const url = process.env.ONEC_EXAMPLE_DYNAMIC_URL
  if (!url) throw new Error('Set ONEC_EXAMPLE_DYNAMIC_URL (format: http://user:password@host/path)')

  return createClient(
    {
      ...parseConnectionUrl(url),
      serverTimezone: 'Europe/Moscow',
    },
    {
      retry: DEFAULT_RETRY_POLICY,
      timeout: 60_000,
      schemaSource: new SchemaSource({ timeout: 90_000, retry: { ...DEFAULT_METADATA_RETRY_POLICY, maxRetries: 1 } }),
    },
  )
}
