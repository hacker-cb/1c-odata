import { type ODataV3Client, OneCDateTime, type UntypedEntity } from '@1c-odata/client'

/**
 * Schema-driven value handling: thanks to the runtime MetadataIndex,
 * `Edm.DateTime` fields arrive as `OneCDateTime` — the base's own clock, no
 * zone: `.date` is the base's day whatever zone this process runs in, its JSON
 * is the wire text, and `.toDate()` gives the instant by `serverTimezone`. A
 * write or a filter takes a `OneCDateTime`, its wire text or a `Date`.
 */
export async function showRecentDocumentDates<F>(client: ODataV3Client<F>): Promise<void> {
  const { value: docs } = await client
    .query<UntypedEntity>('Document_РеализацияТоваровУслуг')
    .orderBy('Date', 'desc')
    .top(3)
    .get()

  process.stdout.write('Recent Document_РеализацияТоваровУслуг dates (read via the runtime schema):\n')
  for (const d of docs) {
    const date = d.Date
    const rendered = OneCDateTime.isOneCDateTime(date)
      ? `${date.date} ${date.time} (instant ${date.toDate().toISOString()})`
      : String(date)
    process.stdout.write(`  ${String(d.Number ?? d.Ref_Key)} — ${rendered}\n`)
  }
}
