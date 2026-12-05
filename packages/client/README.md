# @1c-odata/client

Typed runtime for the 1С:Enterprise OData V3 interface — `createClient` with the schema read from the base's own `$metadata` (`SchemaSource`: cached, refreshed, fingerprinted), `ODataV3Client`, query builder, filter DSL, value-storage helpers, and register helpers.

Server-side only. Pure ESM. Node ≥ 24.18.0.

> ⚠️ **v0.x — pre-release.** API is unstable; see [STABILITY.md](https://github.com/hacker-cb/1c-odata/blob/master/STABILITY.md).
>
> **Upgrading from 0.13?** See the [migration guide](https://github.com/hacker-cb/1c-odata/blob/master/MIGRATION.md): the schema is required, dates read as `OneCDateTime`, codegen is gone.

## Install

```bash
pnpm add @1c-odata/client
```

## Quick start

```ts
import { createClient, defineConnection, type OneCDateTime, parseConnectionUrl } from '@1c-odata/client'
import { and, any } from '@1c-odata/client/filter'

const url = process.env.ONEC_URL
if (!url) throw new Error('Set ONEC_URL')
const conn = defineConnection({ ...parseConnectionUrl(url), serverTimezone: 'Europe/Moscow' })
// The base's schema — downloaded from `$metadata` on the first call, then kept in memory by the process-wide
// `defaultSchemaSource` — and a client with it: DateTime / Int64 / ValueStorage handling is on.
const trade = await createClient(conn)

// A row type of your own gives IDE completion and field-name checks in the filter DSL.
// Nullable where the EDMX declares the property nullable.
// An `Edm.DateTime` reads as a `OneCDateTime` (the base's clock, no zone): `.date`, `.toDate()`, its JSON the wire text.
type Sale = { Ref_Key: string; Date: OneCDateTime | null; Товары: { Сумма: number | null }[] | null }

const { value: docs } = await trade
  .query<Sale>('Document_РеализацияТоваровУслуг')
  .filter((f) => and(f.Date.year().eq(2025), any(f.Товары, (t) => t.Сумма.gt(10000))))
  .top(50)
  .get()
```

See [`examples/dynamic`](https://github.com/hacker-cb/1c-odata/tree/master/examples/dynamic) for a runnable end-to-end consumer, and [the repo README](https://github.com/hacker-cb/1c-odata#readme) for project-wide setup (network config, cross-platform Cyrillic handling, schema sources).

## Error handling

All errors extend `ODataError`; narrow with subclasses (`HTTPError`, `BusinessError`, `ConcurrencyError`, `TimeoutError`, `ValidationError`, …):

```ts
import { HTTPError, ODataError } from '@1c-odata/client'

try {
  await trade.query('Document_РеализацияТоваровУслуг').get()
} catch (e) {
  if (e instanceof HTTPError) console.error(`HTTP ${e.status}`, e.request) // { method, url }, no headers
  else if (e instanceof ODataError) console.error(e.name, e.message)
}
```

A caller-supplied `AbortSignal` abort is rethrown as the native `AbortError` (not an `ODataError`); library-issued timeouts surface as `TimeoutError`.

## Registers

`client.register(set)` wraps 1С register virtual tables (balances / turnovers / slices). Turnover-style tables take a `{ from, to }` range; `balance()` and slices take a single `Period`:

```ts
const balance = await trade
  .register('AccumulationRegister_ТоварыНаСкладах')
  .balance({ Period: new Date('2025-01-01') })
```

See [the repo README](https://github.com/hacker-cb/1c-odata#readme) for the full error model and register reference.

## License

[MIT](./LICENSE)
