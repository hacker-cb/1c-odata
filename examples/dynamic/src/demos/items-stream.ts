import type { ODataV3Client } from '@1c-odata/client'

/** The fields this demo reads — a row type of your own gives the filter DSL its field names. */
interface Item {
  Code: string | null
  Description: string | null
  IsFolder: boolean
}

/**
 * Filter + stream pagination: 20 items (folders filtered out) via 4 HTTP
 * requests of 5 each. `.top(20)` caps the total (logical bound), `pageSize: 5`
 * is the per-request transport size.
 */
export async function streamItems<F>(client: ODataV3Client<F>): Promise<void> {
  const collected: Pick<Item, 'Code' | 'Description'>[] = []

  const iterable = client
    .query<Item>('Catalog_Номенклатура')
    .filter((f) => f.IsFolder.eq(false))
    .select('Code', 'Description')
    .orderBy('Code', 'asc')
    .top(20)
    .stream({ pageSize: 5 })

  for await (const item of iterable) {
    collected.push({ Code: item.Code, Description: item.Description })
  }

  process.stdout.write(`\nItems via stream (collected ${collected.length} items in pages of 5):\n`)
  for (const it of collected) {
    process.stdout.write(`  ${it.Code ?? '?'} — ${it.Description ?? ''}\n`)
  }
}
