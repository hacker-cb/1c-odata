import type { Guid, ODataV3Client } from '@1c-odata/client'

/** The fields this demo reads — a row type of your own gives the filter DSL its field names. */
interface Item {
  Ref_Key: Guid
  Code: string | null
  Description: string | null
  IsFolder: boolean
}

/**
 * Filter + reading by pages: 20 items (folders filtered out) in pages of 5.
 * `.top(20)` caps the read, `pageSize: 5` is the rows per request; the read
 * ends on an empty page, never on a short one.
 *
 * `consistency: 'checked'` reads the set whole or fails with a
 * `ConsistencyError`: the read is ordered by the key (`Ref_Key` — named in the
 * `orderBy()` after `Code`, and in the `select()`), the set's `$count` is taken
 * before and after, and every page after the first opens with the last row
 * read. `stream()` takes the same options and yields the rows one by one.
 */
export async function pageItems<F>(client: ODataV3Client<F>): Promise<void> {
  const pages = client
    .query<Item>('Catalog_Номенклатура')
    .filter((f) => f.IsFolder.eq(false))
    .select('Ref_Key', 'Code', 'Description')
    .orderBy('Code', 'asc')
    .orderBy('Ref_Key', 'asc')
    .top(20)
    .pages({ pageSize: 5, consistency: 'checked' })

  process.stdout.write('\nItems by pages of 5, the read checked whole:\n')
  let n = 0
  for await (const page of pages) {
    n++
    process.stdout.write(`  page ${n}: ${page.map((it) => it.Code ?? '?').join(', ')}\n`)
  }
}
