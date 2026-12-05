import { createClient, parseConnectionUrl } from '@1c-odata/client'

/**
 * The whole "setup": one env var, no config file, no generated files.
 * `createClient` loads the base's schema through the process-wide
 * `defaultSchemaSource` — on the first call it downloads `$metadata` (10+ MB
 * on real bases: give it a few seconds), builds the runtime MetadataIndex and
 * keeps it — and returns a ready client with full DateTime/Int64/ValueStorage
 * handling.
 */
export async function connect() {
  const url = process.env.ONEC_EXAMPLE_DYNAMIC_URL
  if (!url) throw new Error('Set ONEC_EXAMPLE_DYNAMIC_URL (format: http://user:password@host/path)')

  return createClient({
    ...parseConnectionUrl(url),
    serverTimezone: 'Europe/Moscow',
  })
}
