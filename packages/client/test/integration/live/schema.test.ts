import { createClient, type ODataV3Client, SchemaSource } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { activeFixtures } from '../helpers.js'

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

for (const { fixture } of activeFixtures()) {
  const id = fixture.id
  const conn = {
    baseUrl: fixture.baseUrl,
    auth: { username: fixture.username, password: fixture.password },
    serverTimezone: 'Europe/Moscow',
  }
  describe(`live: runtime metadata against ${id}`, () => {
    // One source for the base's tests: the client test takes the schema the first one loaded — one download of
    // the ~15 MB `$metadata` a base, as the shared stand asks; it loads its own only where the first failed.
    const schemaSource = new SchemaSource(DOWNLOAD)

    it('a SchemaSource builds a full index from live $metadata', STALL_TEST, async () => {
      const { index: idx, fingerprint } = await schemaSource.get(conn)
      expect(fingerprint.index).toMatch(/^[0-9a-f]{64}$/)
      expect(idx.schemaNamespace).toBe('StandardODATA')
      expect(Object.keys(idx.schemas).length).toBeGreaterThan(1000)
      expect(idx.entitySetToType['Catalog_Валюты']).toBe('Catalog_Валюты')
      // ValueStorage detection over the wire.
      expect(idx.schemas['Catalog_Файлы']?.valueStorages).toContain('ФайлХранилище')
      // Shape defaults are always resolved and persisted.
      expect(idx.shape).toEqual({ int64Mode: 'number', dateMode: 'date' })
    })

    it('createClient queries a base with zero generated files', STALL_TEST, async () => {
      const client = await createClient(conn, { schemaSource, timeout: 30_000 })
      const { value } = await client.query('Catalog_Валюты').top(2).get()
      expect(Array.isArray(value)).toBe(true)
      expect(value.length).toBeGreaterThan(0)
      expect(typeof value[0]?.Ref_Key).toBe('string')
      // Enum roundtrip on the same download — the trade base's field: what 1С sends for an enum-typed field is a
      // member of the enum its live `$metadata` declares.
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
