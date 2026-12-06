import type { ODataV3Client } from '@1c-odata/client'
import { beforeAll, describe, expect, it } from 'vitest'
import { activeFixtures, LIVE_SCHEMA_TIMEOUT, liveClient, liveSchema } from '../helpers.js'

// The live `$metadata` itself: the schema every live test of a base reads by — loaded once a run by `liveSchema`
// (`helpers.ts`, which holds the retry on a stalled stand, #298) — and a client made from it with zero generated
// files. No download of its own: the one a base gets per run is this file's subject as much as any (#392).
//
// The client test's own reads can stall too: each carries a client timeout (30 s), and vitest retries the test — on
// a timeout or a broken-off read alone, so any other failure, an HTTP error page among them, still shows at once —
// after a pause: a stalled attempt fails at 30 s and the next starts afresh. The schema is in memory by then
// (`beforeAll`), so a retry asks 1С for the rows alone. The test timeout applies to each attempt.
const STALL_TEST = {
  timeout: 60_000,
  retry: {
    count: 2,
    delay: 20_000,
    condition:
      /^Request timed out after \d+ms$|^Network error: .*\b(ETIMEDOUT|ECONNRESET|terminated|UND_ERR_CONNECT_TIMEOUT)\b/,
  },
}

for (const { fixture } of activeFixtures()) {
  const id = fixture.id
  describe(`live: runtime metadata against ${id}`, () => {
    let client: ODataV3Client
    beforeAll(async () => {
      client = await liveClient(fixture, { timeout: 30_000 })
    }, LIVE_SCHEMA_TIMEOUT)

    it('a SchemaSource builds a full index from live $metadata', async () => {
      const { index: idx, fingerprint } = await liveSchema(fixture)
      expect(fingerprint.index).toMatch(/^[0-9a-f]{64}$/)
      expect(idx.schemaNamespace).toBe('StandardODATA')
      expect(Object.keys(idx.schemas).length).toBeGreaterThan(1000)
      expect(idx.entitySetToType['Catalog_Валюты']).toBe('Catalog_Валюты')
      // ValueStorage detection over the wire.
      expect(idx.schemas['Catalog_Файлы']?.valueStorages).toContain('ФайлХранилище')
      // The index is the schema alone: the data shape is the client's (#367).
      expect(idx).not.toHaveProperty('shape')
    })

    it('createClient queries a base with zero generated files', STALL_TEST, async () => {
      const { value } = await client.query('Catalog_Валюты').top(2).get()
      expect(Array.isArray(value)).toBe(true)
      expect(value.length).toBeGreaterThan(0)
      expect(typeof value[0]?.Ref_Key).toBe('string')
      // Enum roundtrip — the trade base's field: what 1С sends for an enum-typed field is a member of the enum its
      // live `$metadata` declares.
      if (id.startsWith('trade')) await expectEnumRoundtrip(client)
    })
  })
}

const ENUM_NAME = 'СпособыУстановкиКурсаВалюты'
const ENUM_FIELD = 'СпособУстановкиКурса'

async function expectEnumRoundtrip(client: ODataV3Client): Promise<void> {
  const members = new Set(client.metadataIndex?.enums?.[ENUM_NAME]?.members.map((m) => m.name))
  expect(members.size, `live $metadata declares no members of ${ENUM_NAME}`).toBeGreaterThan(0)
  const { value } = await client
    .query<Record<string, unknown>>('Catalog_Валюты')
    .top(20)
    .select('Description', ENUM_FIELD)
    .get()
  const seen = new Set<string>()
  for (const row of value) {
    const v = row[ENUM_FIELD]
    // 1С sends null or an empty string for a currency with no update method — the empty string is its wire form
    // of the default (zero-index) value: not a named member, so skipped.
    if (v === null || v === undefined || v === '') continue
    expect(typeof v).toBe('string')
    expect([...members], `Catalog_Валюты.${ENUM_FIELD} sent "${String(v)}"`).toContain(v)
    seen.add(v as string)
  }
  // At least one non-empty sample, or the check above holds vacuously.
  expect(seen.size).toBeGreaterThan(0)
}
