import { randomUUID } from 'node:crypto'
import type { ODataV3Client } from '@1c-odata/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { activeFixtures, LIVE_SCHEMA_TIMEOUT, liveClient, testPrefix, writesAllowed } from '../helpers.js'

/** How often `afterAll` looks a begun record up, and how far apart: a POST may be committed after it was given up. */
const CLEANUP_LOOKUPS = 3
const CLEANUP_PAUSE_MS = 10_000

for (const { fixture, profile } of activeFixtures()) {
  describe.skipIf(!writesAllowed() || !profile.crud)(`live write CRUD: ${fixture.id}`, () => {
    const crud = profile.crud!
    let client: ODataV3Client
    const created: string[] = []
    // The prefix of each record a test began to write and did not finish with (#400): a POST 1С made whose reply
    // did not read (`ParseError`, `written: true`) — its key in the reply, if any, unread — or whose reply came too
    // late. `afterAll` finds such a record by its own description, so it removes no record but the test's.
    const begun: string[] = []

    beforeAll(async () => {
      client = await liveClient(fixture)
    }, LIVE_SCHEMA_TIMEOUT)

    afterAll(async () => {
      // Defensive cleanup — drop anything we created if the test exited mid-flow.
      for (const ref of created) {
        try {
          await client.entity(crud.catalogName, ref).delete({ timeout: 30_000 })
        } catch {
          // best effort
        }
      }
      // A POST may still be committed after the call gave up on it: each prefix is looked up a few times, apart —
      // only where the test did not finish, so a passing run asks nothing more of the stand.
      for (const prefix of begun) {
        for (let attempt = 0; attempt < CLEANUP_LOOKUPS; attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, CLEANUP_PAUSE_MS))
          try {
            const rows = await client
              .query<Record<string, string>>(crud.catalogName)
              .filter((f) => (f[crud.descField] as (typeof f)[string]).startsWith(prefix))
              .select('Ref_Key')
              .get({ timeout: 30_000 })
            for (const row of rows.value) {
              if (row.Ref_Key !== undefined)
                await client.entity(crud.catalogName, row.Ref_Key).delete({ timeout: 30_000 })
            }
          } catch {
            // best effort
          }
        }
      }
    }, 240_000)

    it(`POST -> PATCH -> markForDeletion -> DELETE on ${crud.catalogName}`, async () => {
      // Unique to this run: two runs starting in the same millisecond share no prefix, so neither cleans up the other's.
      const prefix = `${testPrefix()}${randomUUID().slice(0, 8)}_`

      // 1. CREATE — begun before the POST: whatever becomes of its reply, `afterAll` finds the record (#400).
      begun.push(prefix)
      const created1 = await client
        .entity<{ Ref_Key: string; Description: string; DataVersion: string }>(crud.catalogName)
        .create({ [crud.descField]: `${prefix}initial` }, { timeout: 30_000 })
      expect(created1.Ref_Key).toMatch(/^[0-9a-f]{8}-/i)
      const refKey = created1.Ref_Key
      created.push(refKey)
      const initialDataVersion = created1.DataVersion

      // 2. PATCH (rename)
      const patched = await client
        .entity<{ Ref_Key: string; Description: string; DataVersion: string }>(crud.catalogName, refKey)
        .patch({ [crud.descField]: `${prefix}renamed` }, { timeout: 30_000 })
      expect(patched.Description).toBe(`${prefix}renamed`)
      expect(patched.DataVersion).not.toBe(initialDataVersion)

      // 3. PATCH (mark for deletion via sugar)
      const marked = await client
        .entity<{ Ref_Key: string; DeletionMark: boolean }>(crud.catalogName, refKey)
        .markForDeletion({ timeout: 30_000 })
      expect(marked.DeletionMark).toBe(true)

      // 4. DELETE (physical)
      await client.entity(crud.catalogName, refKey).delete({ timeout: 30_000 })

      // Mark as cleaned-up so afterAll skips
      created.pop()
      begun.pop()
    }, 90_000)
  })
}
