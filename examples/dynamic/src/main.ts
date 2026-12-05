import { NetworkError, TimeoutError } from '@1c-odata/client'
import { connect, STALLED_EXIT_CODE } from './client.js'
import { listTopCurrencies } from './demos/currencies.js'
import { showRecentDocumentDates } from './demos/dates.js'
import { streamItems } from './demos/items-stream.js'
import { describeSchema } from './demos/schema.js'

async function main(): Promise<void> {
  const client = await connect()
  describeSchema(client)
  await listTopCurrencies(client)
  await showRecentDocumentDates(client)
  await streamItems(client)
}

main().catch((err) => {
  process.stderr.write(`\nDemo failed: ${err instanceof Error ? err.message : String(err)}\n`)
  // A base that stopped answering or dropped the connection — worth running again, unlike any other failure.
  process.exit(err instanceof TimeoutError || err instanceof NetworkError ? STALLED_EXIT_CODE : 1)
})
