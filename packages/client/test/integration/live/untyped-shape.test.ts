import type { ODataV3Client } from '@1c-odata/client'
import { beforeAll, describe, expect, it } from 'vitest'
import { activeFixtures, LIVE_SCHEMA_TIMEOUT, liveClient } from '../helpers.js'

// The data-shape contract against live bases with no row type of the caller's own (see STABILITY.md "The schema
// is required"): every value is read by the type the schema declares — Edm.Int64 per `int64Mode`, a number by
// DEFAULT_SHAPE; no type is guessed from a value (#367).
for (const { fixture, profile } of activeFixtures()) {
  describe(`live untyped shape: ${fixture.id}`, () => {
    let client: ODataV3Client
    beforeAll(async () => {
      client = await liveClient(fixture)
    }, LIVE_SCHEMA_TIMEOUT)

    it('Edm.Int64 reads as a number by the schema (LineNumber)', async () => {
      // Tabular-part entity set of the smoke document — LineNumber is the
      // standard Edm.Int64 key every 1С tabular part has.
      const { value } = await client.query(`${profile.smoke.countDocument}_Товары`).top(1).get()
      // Tolerate an empty base: no rows → nothing to assert against.
      if (value.length === 0) return
      expect(typeof value[0]?.LineNumber).toBe('number')
    }, 60_000)
  })
}
