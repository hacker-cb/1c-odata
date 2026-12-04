import { type Connection, parseConnectionUrl } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { createDynamicClient, fetchMetadataIndex } from '../../../src/index.js'

// Live fixtures — same registry contract as packages/client integration tests
// (snapshots/README.md): `ONEC_<ID>_URL` env vars from the repo-root
// .env.local. Without them this file produces zero suites and vitest's
// passWithNoTests lets the run skip cleanly.
const FIXTURE_IDS = ['trade_v11.5', 'bp_v3.0'] as const

function activeConnections(): Array<{ id: string; conn: Connection }> {
  const out: Array<{ id: string; conn: Connection }> = []
  for (const id of FIXTURE_IDS) {
    const variable = `ONEC_${id.replace(/\./g, '_').toUpperCase()}_URL`
    const fullUrl = process.env[variable]
    if (!fullUrl) continue
    try {
      out.push({ id, conn: { ...parseConnectionUrl(fullUrl), serverTimezone: 'Europe/Moscow' } })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // In CI a set URL that does not parse is an error — skipped, it left test-live green without that base (#335).
      if (process.env.CI === 'true') {
        throw new Error(`[fetch-metadata.live] fixture ${id}: ${variable} is set but does not parse — ${msg}`)
      }
      console.warn(`[fetch-metadata.live] skipping fixture ${id}: ${msg}`)
    }
  }
  return out
}

// At times the 1С stand stops answering: a GET of `$metadata` (~15 MB, 4–14 s in CI) breaks off with `read
// ETIMEDOUT` after about 73 s, on both bases at once, with no defect in the code (#298: test-live / test-write on
// #288, #291, #297 — run 46284157594 among them; each time a rerun passed). As for the turnover tables (#238, #250),
// each download carries a client timeout (30 s), and vitest retries the test — on a timeout or a broken-off read
// alone, so any other failure, an HTTP error page among them, still shows at once — after a pause: a stalled
// attempt fails at 30 s and the next starts afresh, the last at 100 s. Three attempts 20 s apart take at most
// 130 s a test, 520 s for the four of this file — inside the 10-minute CI job, whose other packages run beside it.
// The test timeout applies to each attempt. The download's own retries are off (`retry: false`): a
// broken-off read retried inside one attempt would eat its 60 s and leave vitest's retry, which owns
// that budget, nothing to start afresh with.
const DOWNLOAD = { timeout: 30_000, retry: false } as const
// The condition is matched against the error's message (vitest takes no function here): a `TimeoutError` reads
// "Request timed out after <n>ms", a `NetworkError` "Network error: …" — an `HTTPError` page reads neither.
const STALL_TEST = {
  timeout: 60_000,
  retry: {
    count: 2,
    delay: 20_000,
    condition: /^Request timed out after \d+ms$|^Network error: .*\b(ETIMEDOUT|terminated|UND_ERR_CONNECT_TIMEOUT)\b/,
  },
}

for (const { id, conn } of activeConnections()) {
  describe(`live: runtime metadata against ${id}`, () => {
    it('fetchMetadataIndex builds a full index from live $metadata', STALL_TEST, async () => {
      const idx = await fetchMetadataIndex(conn, DOWNLOAD)
      expect(idx.schemaNamespace).toBe('StandardODATA')
      expect(Object.keys(idx.schemas).length).toBeGreaterThan(1000)
      expect(idx.entitySetToType['Catalog_Валюты']).toBe('Catalog_Валюты')
      // ValueStorage detection over the wire — same contract the codegen path pins.
      expect(idx.schemas['Catalog_Файлы']?.valueStorages).toContain('ФайлХранилище')
      // Shape defaults are always resolved and persisted.
      expect(idx.shape).toEqual({ int64Mode: 'number', dateMode: 'date' })
    })

    it('createDynamicClient queries a base with zero generated files', STALL_TEST, async () => {
      const client = await createDynamicClient(conn, { ...DOWNLOAD, client: { timeout: 30_000 } })
      const { value } = await client.query('Catalog_Валюты').top(2).get()
      expect(Array.isArray(value)).toBe(true)
      expect(value.length).toBeGreaterThan(0)
      expect(typeof value[0]?.Ref_Key).toBe('string')
    })
  })
}
