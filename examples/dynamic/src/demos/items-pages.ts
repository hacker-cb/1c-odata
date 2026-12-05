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
 * `.top(20)` caps the read — no request past the 20th row; without it the
 * read would end on an empty page, never on a short one. `pageSize: 5` is the
 * rows per request.
 *
 * `consistency: 'checked'` reads the set whole or fails with a
 * `ConsistencyError`: ordered by the key (`Ref_Key` — the default order, so no
 * `orderBy()`: an order by a field that changes, such as `Code`, weakens the
 * guarantee), the set's `$count` taken before and after, every page after the
 * first opening with the last row read. A `select()` names the key.
 * `stream()` takes the same options and yields the rows one by one.
 */
export async function pageItems<F>(client: ODataV3Client<F>): Promise<void> {
  const pages = client
    .query<Item>('Catalog_Номенклатура')
    .filter((f) => f.IsFolder.eq(false))
    .select('Ref_Key', 'Code', 'Description')
    .top(20)
    .pages({ pageSize: 5, consistency: 'checked' })

  process.stdout.write('\nItems by pages of 5, the read checked whole:\n')
  let n = 0
  for await (const page of pages) {
    n++
    for (const it of page) process.stdout.write(`  page ${n}: ${it.Code ?? '?'} — ${it.Description ?? ''}\n`)
  }
}
