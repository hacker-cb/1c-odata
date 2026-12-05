import { clientOptionsFromConnection, ODataV3Client } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { fetchMetadataIndex } from '../../../src/index.js'
import { activeConnections } from '../fixtures.js'

// The values 1С sends for an enum-typed field are members of the enum its live `$metadata` declares: the member
// list comes from `MetadataIndex.enums.СпособыУстановкиКурсаВалюты` of the index built from that base's own
// `$metadata`, and every wire value read must be among them.
//
// A stalled stand is retried as `fetch-metadata.test.ts` retries it — see the comment there.
const DOWNLOAD = { timeout: 30_000, retry: false } as const
const STALL_TEST = {
  timeout: 60_000,
  retry: {
    count: 2,
    delay: 20_000,
    condition: /^Request timed out after \d+ms$|^Network error: .*\b(ETIMEDOUT|terminated|UND_ERR_CONNECT_TIMEOUT)\b/,
  },
}

const ENUM_NAME = 'СпособыУстановкиКурсаВалюты'
const ENTITY = 'Catalog_Валюты'
const FIELD = 'СпособУстановкиКурса'

for (const { id, conn } of activeConnections()) {
  // The BP base has Catalog_Валюты too, but the field is the trade base's. Keep narrow.
  if (!id.startsWith('trade')) continue

  describe(`live enum roundtrip: ${id}`, () => {
    it(`every ${ENTITY}.${FIELD} value is a member of ${ENUM_NAME}`, STALL_TEST, async () => {
      const metadataIndex = await fetchMetadataIndex(conn, DOWNLOAD)
      const enumDecl = metadataIndex.enums?.[ENUM_NAME]
      if (!enumDecl) throw new Error(`live $metadata of ${id} declares no enum "${ENUM_NAME}"`)
      const memberNames = new Set(enumDecl.members.map((m) => m.name))
      expect(memberNames.size).toBeGreaterThan(0)

      const client = new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex, timeout: 30_000 })
      const result = await client
        .query<{ Description: string; [k: string]: unknown }>(ENTITY)
        .top(20)
        .select('Description', FIELD)
        .get()

      expect(result.value.length).toBeGreaterThan(0)
      const seenValues = new Set<string>()
      for (const row of result.value) {
        const v = row[FIELD]
        // 1С may send null or an empty string for a currency without a configured update method — the empty
        // string is its wire form of the default (zero-index) enum value: not a named member, so skipped.
        if (v === null || v === undefined || v === '') continue
        expect(typeof v).toBe('string')
        const sv = v as string
        seenValues.add(sv)
        if (!memberNames.has(sv)) {
          throw new Error(
            `${ENTITY}.${FIELD} wire value "${sv}" is NOT in the live ${ENUM_NAME} members: ` +
              `${[...memberNames].join(', ')}`,
          )
        }
      }
      // At least one non-empty sample, or the check above holds vacuously.
      expect(seenValues.size).toBeGreaterThan(0)
    })
  })
}
