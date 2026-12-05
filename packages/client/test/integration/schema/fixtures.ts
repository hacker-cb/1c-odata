import { type Connection, parseConnectionUrl } from '@1c-odata/client'

// Live fixtures — same registry contract as packages/client integration tests
// (snapshots/README.md): `ONEC_<ID>_URL` env vars from the repo-root
// .env.local. Without them the live suite produces zero suites and vitest's
// passWithNoTests lets the run skip cleanly.
const FIXTURE_IDS = ['trade_v11.5', 'bp_v3.0'] as const

/**
 * The live connections whose `ONEC_<ID>_URL` is set and parses. A set URL
 * that does not parse is skipped with a warning locally, and throws in CI
 * (`CI=true`): skipped there, it left test-live green without that base
 * (#335). The message carries no part of the URL.
 */
export function activeConnections(): Array<{ id: string; conn: Connection }> {
  const out: Array<{ id: string; conn: Connection }> = []
  for (const id of FIXTURE_IDS) {
    const variable = `ONEC_${id.replace(/\./g, '_').toUpperCase()}_URL`
    const fullUrl = process.env[variable]
    if (!fullUrl) continue
    try {
      out.push({ id, conn: { ...parseConnectionUrl(fullUrl), serverTimezone: 'Europe/Moscow' } })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (process.env.CI === 'true') {
        throw new Error(`[fetch-metadata.live] fixture ${id}: ${variable} is set but does not parse — ${msg}`)
      }
      console.warn(`[fetch-metadata.live] skipping fixture ${id}: ${msg}`)
    }
  }
  return out
}
