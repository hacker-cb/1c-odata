# 1c-odata

[![CI](https://github.com/hacker-cb/1c-odata/actions/workflows/ci.yml/badge.svg)](https://github.com/hacker-cb/1c-odata/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/@1c-odata/client)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@1c-odata/client)](./LICENSE)

TypeScript library for the standard OData interface of 1С:Enterprise 8 — OData protocol **version 3.0** (the dialect any modern 1С 8.3 base exposes; 1С does not offer an OData 4.0 interface). Ergonomic filter API, and schema-driven date / Int64 / ValueStorage handling read from the base's own `$metadata` — [any base, zero generated files](#schema-sources).

> **Server-side only.** Built on server runtime APIs (`globalThis.fetch`, `Buffer`, `fs`), so it does not run in a browser. Minimum Node: **24.18.0** (active LTS). Pure ESM.
>
> ⚠️ **v0.x — pre-release.** API is unstable; see [`STABILITY.md`](./STABILITY.md).
>
> **Upgrading from 0.13?** 0.14 makes the schema required, reads dates as `OneCDateTime` and removes codegen — see [`MIGRATION.md`](./MIGRATION.md).

## Packages

| Package | npm | Role |
|---|---|---|
| [`@1c-odata/client`](./packages/client) | [![npm](https://img.shields.io/npm/v/@1c-odata/client)](https://www.npmjs.com/package/@1c-odata/client) | Typed runtime — `createClient` and the schema source (`$metadata` → index, cached), `ODataV3Client`, query builder, filter, value-storage, register helpers |
| [`@1c-odata/mcp`](./packages/mcp) | [![npm](https://img.shields.io/npm/v/@1c-odata/mcp)](https://www.npmjs.com/package/@1c-odata/mcp) | Local (stdio) MCP server for AI agents — read-only schema introspection + OData queries against any base via live `$metadata`, plus a connection-manager CLI. Built on `client` |

**AI agents:** `@1c-odata/mcp` (local, stdio) exposes read-only schema introspection + queries against any base — see its package README.

JSDoc on the public API is the canonical reference. Hover anything imported from `@1c-odata/client` in your IDE.

## Quick start

```bash
pnpm add @1c-odata/client
```

```ts
import { createClient, defineConnection, type OneCDateTime, parseConnectionUrl } from '@1c-odata/client'
import { and, any } from '@1c-odata/client/filter'

const url = process.env.ONEC_URL
if (!url) throw new Error('Set ONEC_URL (format: http://user:pwd@host/path)')
const conn = defineConnection({
  ...parseConnectionUrl(url),
  serverTimezone: 'Europe/Moscow', // REQUIRED IANA timezone; no default
})

// The base's schema — downloaded from `$metadata` on the first call, then kept in memory — and a client with it:
// DateTime / Int64 / ValueStorage handling is on.
const trade = await createClient(conn)

// A row type of your own gives IDE completion and field-name checks in the filter DSL.
// Nullable where the EDMX declares the property nullable.
type Sale = { Ref_Key: string; Date: OneCDateTime | null; Товары: { Сумма: number | null }[] | null }

const { value: docs } = await trade
  .query<Sale>('Document_РеализацияТоваровУслуг')
  .filter((f) => and(f.Date.year().eq(2025), any(f.Товары, (t) => t.Сумма.gt(10000))))
  .top(50)
  .get()
```

See [`examples/dynamic`](./examples/dynamic) for a runnable end-to-end consumer.

**The service root.** `baseUrl` is the OData root, `http(s)://<host>/<base>/odata/standard.odata`, and every request path (`/$metadata`, `/<EntitySet>`, `/$count`) is appended to it as written. So it is checked before anything is sent: a non-empty `http:` / `https:` URL with no credentials (`parseConnectionUrl` splits them off), no query string or fragment, and no whitespace or control character at its ends — `validateConnection`, the `ODataV3Client` constructor, `createClient` and `SchemaSource` throw an `InvalidArgumentError` naming the field, with no part of the URL in the message. `parseConnectionUrl` checks the same but drops the spaces, tabs and newlines at the ends of its URL, as the URL parser does — it rebuilds `baseUrl` from the parsed parts, so a URL read from a file with its trailing newline still works.

**The rest of the connection** is checked by the same rules wherever it enters — `validateConnection`, the `ODataV3Client` constructor, `createClient`, and `SchemaSource` for all but the timezone, which the schema does not use: `serverTimezone` is an IANA zone name (`Europe/Moscow`, `UTC`); a fixed UTC offset (`+03:00`) is refused, since it ignores daylight saving — a zone that never changes its offset has a name too (`Asia/Kolkata` for +05:30, or for a whole hour its `Etc` name: `Etc/GMT-3` is UTC+3, the sign inverted). `auth.username` holds no `:` (Basic auth splits `user:password` at the first one — RFC 7617), and neither does `BasicAuth` nor `parseConnectionUrl` take one. `shape.int64Mode` is `'number'`, `'bigint'` or `'string'`, `shape.decimalMode` `'number'` or `'string'` — a typo fails at once rather than leaving Int64 a string; the `dateMode` 0.14 removed is refused. `shape` is the client's setting, not the schema's: the index holds none.

## Schema sources

The client always has a schema — a `MetadataIndex`: every value it reads and every field it writes goes by the type the schema declares (DateTime / Int64 / ValueStorage handling, `validateOnWrite`); there is no client without one, and no type is guessed from a value or a name. The client doesn't care where the schema comes from — these are **peer sources, all producing identical runtime behavior**:

| Source | How |
|---|---|
| **Live, cached** | `createClient(conn)` — the schema from a `SchemaSource` (the process-wide `defaultSchemaSource` unless you pass one): downloaded from `$metadata` on a base's first call, kept in memory, optionally in a store of your own (the [Quick start](#quick-start) above) |
| **Your own EDMX** | `buildMetadataIndex(xml)` over EDMX text you hold — a small fragment for tests, a stored copy |
| **A revived index** | `parseMetadataIndex(JSON.parse(text))` — an index you stored yourself |

Compile-time types are your own in every case: pass a row type to `query<T>()` and a `Functions` interface to `createClient<F>()` / `ODataV3Client<F>`. The live source below is runnable in [`examples/dynamic`](./examples/dynamic).

### The schema source: any base, zero generated files

```ts
import { createClient } from '@1c-odata/client'

const client = await createClient(
  {
    baseUrl: 'http://1c.example.com/base/odata/standard.odata',
    auth: { username: 'user', password: 'pass' },
    serverTimezone: 'Europe/Moscow',
  },
  { validateOnWrite: true },
)

const { value } = await client.query('Catalog_Валюты').top(5).get()
```

`createClient` takes the base's schema from a `SchemaSource` and returns a ready `ODataV3Client` — full DateTime / Int64 / ValueStorage handling and write validation. The source keeps each base's schema in memory, keyed by the service root and the user name:

- **One download at a time.** Concurrent clients of a base wait for one `$metadata` download (10+ MB on real bases, a couple of seconds) — and only the very first does: later calls answer from memory. A caller's `signal` ends its own wait, not the shared download. The password is no part of the key: a schema in memory is handed to its root and user without asking 1С, and the client's first request checks the password.
- **Fresh by age.** 1С sends `$metadata` without `ETag` / `Last-Modified`, so freshness goes by age: past `ttl` (24 h by default) the source answers with the schema it holds at once and loads a new one in the background. `refresh(conn)` loads again now, `refresh(conn, { ifOlderThan })` only where the last attempt ended that long ago. No call ever waits for a refresh: a schema is an immutable snapshot, replaced when the new one is ready.
- **A store across restarts.** Give the source a `SchemaStore` — `get(key)` / `set(key, value)` of JSON text over your file, database or cache — and a process starts from the stored schema instead of downloading it.
- **A fingerprint.** `schema.fingerprint` — SHA-256 of the index, whole (`index`) and per entity set (`sets`) — records which schema a read ran under.
- **Clients follow the source.** A client of `createClient` reads the source's snapshot at each call: `client.schema` is the one it reads by now. Once the source holds a new one — your `refresh()`, a load past `ttl`, another client's refresh — the client reads by it from its next call on and tells `hooks.schemaRefreshed` (`{ key, previous, current, cause }`), once per change; that hook is not waited for, and what it throws is dropped. A call past `ttl` starts the background load itself, so a long-lived client never needs `get` to stay fresh. A client given its index alone (`new ODataV3Client({ metadataIndex })`) keeps it.

```ts
import { createClient, SchemaSource } from '@1c-odata/client'

const schemas = new SchemaSource({ store: myStore, ttl: 6 * 3_600_000 })
const client = await createClient(conn, {
  schemaSource: schemas,
  hooks: { schemaRefreshed: (e) => audit.log('schema', e.previous.fingerprint.index, '→', e.current.fingerprint.index) },
})
const schema = client.schema.fingerprint.index // the schema the next call reads by
const { value } = await client.query('Catalog_Валюты').get()
audit.schema = schema // — unless schemaRefreshed told of another one meanwhile
```

`defaultSchemaSource` holds every base's schema until `delete(conn)`; a process walking many bases or users deletes those it is done with, or uses a source of its own. For tests without a live base, build the index from a small EDMX fragment: `new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex: buildMetadataIndex(xml) })`.

### The schema is required

A request goes only where the schema has it, and names only what it holds. Before any request every name of it is checked against the client's current schema — the entity set or virtual table it goes to, each name of its `$select` / `$orderby` / `$expand`, each field its filter DSL uses (a `raw()` expression is not checked, nor a virtual table's parameters such as `Condition`) — and one the schema does not hold is an `UnknownSchemaNameError` (an `InvalidArgumentError`): where it is (`place`: `entitySet`, `$select`, `$orderby`, `$expand`, `filter`), the path and the segment missing, the type it was looked for in, when the schema was loaded, and up to five similar names. The request is not sent, and the schema is **not** refreshed for it — a name the schema lacks is almost always a typo or another base, while a refresh downloads 10+ MB and costs 1С a couple of seconds. A field the base gained since the schema was loaded is known after `SchemaSource.refresh()`, a restart, or the schema's `ttl`.

```ts
try {
  await client.query('Catalog_Валюты').select('Наименованиее').get()
} catch (e) {
  if (e instanceof UnknownSchemaNameError) console.log(e.place, e.segment, e.suggestions) // '$select' 'Наименованиее' ['Наименование']
}
```

A path walks from the rows through a navigation, a tabular part, a complex value (`ValueType/NumberQualifiers/Digits`), or a reference of composite type with its type segment (`Договор/Document_X/Номер`); which types such a reference may hold the EDMX does not say, so any type the index holds passes. A `$select` may name the presentation fields `$metadata` leaves out — `Presentation`, `<field>____Presentation`, `*____Presentation` (docs 17.4). A call is built and its reply read by one snapshot of the schema; a filter built by an older one, whose field the new schema types otherwise (`Edm.Guid` or not), is refused — build it again. Inside, the schema decides each value:

| Capability | By the schema |
|---|---|
| IDE completion / field-name safety | with row types of your own (`UntypedEntity` — an open index signature — otherwise) |
| Every value on read / write | by its declared type — [the type contract](#the-type-contract) below |
| ValueStorage triples on read | grouped into `{ contentType, base64Data }` |
| `$select` on the wire | a ValueStorage `<X>` goes as `<X>_Base64Data,<X>_Type`; a field of composite type `Договор` brings its `Договор_Type`, and so does an `$expand` through it (`Договор/Document_X/…`) |
| A field of composite type (`Значение` + `Значение_Type`) | read by the type its row names in `Значение_Type` — `Edm.Boolean` a `boolean`, a number a `number`, `Edm.DateTime` a `OneCDateTime`, a reference its GUID string, `StandardODATA.Undefined` `null`; written back as a string by the body's `Значение_Type`; compared in a filter by the type of the value given — `f.Значение.eq(true)` → `Значение eq true`, a number bare, a date `datetime'…'`, a string quoted — [the type contract](#the-type-contract) below |
| Tabular parts, complex values, expanded entities, a composite reference's `Договор_Expanded` | read with their own type's schema; where it is not found, or a value's form does not fit its type, the read is a `ParseError` naming the field and the type |
| A field of the reply the schema does not declare, or of another JSON type than its field's | the base changed: the client refreshes its schema source once and reads the same reply again — `schemaRefreshed` with `cause: 'response'`; what that does not settle is a `SchemaMismatchError` (a `ParseError`: `entitySet`, `fields`, `fingerprint`). Protocol keys (`odata.*`, `…@…`) and the presentation fields (`Presentation`, `<P>____Presentation`, read as strings) are no such fields. On the reply of a `create()` / `patch()` / `put()` the error has `written: true` and `entityKey`: the write was made — read the entity again, do not repeat it |
| A field of a write body | must be one the schema declares — a navigation, a `<P>_Expanded`, an `odata.*` key or an unknown name is refused with `InvalidArgumentError` naming its path |
| `validateOnWrite` | ✅ |
| GUID strings in the filter DSL | `guid'…'` for a field the schema types `Edm.Guid`, by name or at the end of a path (`'Контрагент/Ref_Key'`); `guid('…')` for a computed operand |

### The type contract

One rule per type, the same on read, write and in the filter DSL; a value of another kind is a `ParseError` on read and an `InvalidArgumentError` naming its path on write or in a filter, never guessed at:

| Edm (1С) | Read gives | JSON (`toJSON`) | Write / filter take |
|---|---|---|---|
| `Edm.DateTime` («Дата») | `OneCDateTime` — the base's clock, no zone: `.date` `YYYY-MM-DD`, `.time`, `.year`…`.second`, `.toDate()` the instant in `serverTimezone`; the empty date `0001-01-01T00:00:00` → `null` | the wire text `YYYY-MM-DDTHH:mm:ss` — no day shifted | a `OneCDateTime`, its wire text, a `Date` (its clock in `serverTimezone`); `null` → the empty date |
| `Edm.Int64` | `number`; past ±(2^53 − 1) a `ParseError`; `int64Mode: 'bigint' \| 'string'` on request | number / string | `number` (a safe integer), `bigint`, a decimal string |
| `Edm.Byte`, `SByte`, `Int16`, `Int32` | `number` in the type's range | number | `number`, `bigint`, a decimal string in range |
| `Edm.Double`, `Single`, `Decimal` (1С's fractional numbers are `Edm.Double`) | `number` equal, as a decimal value, to the text 1С sent — `1.10` and `1E2` read as `1.1` and `100`, `12345678901234567.89` is a `ParseError`; `decimalMode: 'string'` on request — exactly that text | number / the text | a finite `number`, a decimal string (sent as written, no digit lost) |
| `Edm.Guid` | `Guid` (a string); the empty reference `EMPTY_GUID` | string | a GUID string; `guid'…'` in a URL |
| `Edm.Boolean`, `Edm.String`, enumerations | as they are | as they are | as they are |
| ValueStorage | `ValueStorage` (`{ contentType, base64Data }`) | the same | the same |

Another `Edm.*` type (`Edm.DateTimeOffset`, `Edm.Time`) is a `ParseError` — 1С declares none.

```ts
import { OneCDateTime } from '@1c-odata/client'

const { value: [doc] } = await trade.query<Sale>('Document_РеализацияТоваровУслуг').top(1).get()
doc?.Date?.date // '2025-03-31' — the base's day, whatever zone this process runs in
doc?.Date?.toDate() // the instant, by serverTimezone
JSON.stringify(doc?.Date) // '"2025-03-31T23:30:00"'
trade.query<Sale>('Document_РеализацияТоваровУслуг').filter((f) => f.Date.ge(OneCDateTime.of(2025, 1, 1)))
```

`OneCDateTime` has no `valueOf`: `a < b` compares the wire texts — ordered as the clock is — and `==` compares references; use `a.equals(b)` and `OneCDateTime.compare` (for `sort`). `OneCDateTime.parse(wire, zone?)`, `.of(y, m, d, h?, mi?, s?)` and `.fromDate(date, zone)` build one; `toDate()` of one built without a zone needs it passed.

Checking the fractional numbers costs a look over the reply's text for numeric tokens of 16 characters or more, or with an exponent (≈ +9 % on a 10 000-row page): only a page holding one is parsed with `JSON.parse`'s source access (≈ +77 %); long digits inside a string (a bank account) take that path too, harmlessly. `decimalMode: 'string'` always does.

Daylight saving: 1С stores wall-clock time without checking it against the zone, so `OneCDateTime.toDate()` of a time a switch skips gives the instant moved forward by the gap, and of a time passed twice the earlier instant (`Temporal`'s `'compatible'` rule); `parseInZone(naive, zone, { disambiguation: 'reject' })` refuses a skipped time instead. A string that names no real date-time (`2026-02-30T00:00:00`), or carries a fraction of a second, in a field the schema types `Edm.DateTime` is a `ParseError`.

A composite key (registers, tabular rows) is an object whose values are written by the types the set's schema declares for its fields — a GUID field's string `guid'…'`, a date-time field's `OneCDateTime` / wire text / `Date` `datetime'…'`, a number bare, a string quoted; a field the schema does not declare is refused. So a row read back keys itself:

```ts
type Rate = { Period: OneCDateTime | null; Валюта_Key: string; Курс: number }
const { value: [row] } = await client.query<Rate>('InformationRegister_КурсыВалют').top(1).get()
if (row) {
  // The empty date reads as `null`: key it with ONEC_EMPTY_DATE (from '@1c-odata/client').
  const key = { Period: row.Period ?? ONEC_EMPTY_DATE, Валюта_Key: row.Валюта_Key }
  await client.entity<Rate>('InformationRegister_КурсыВалют', key).get()
}
```

In the filter DSL a value compared with a field is written as the field's type takes it — a string compared with a GUID field `guid'…'` (1С matches no rows for a reference compared with a plain `'…'`), a date `datetime'…'`, a number bare. The field type comes from the `MetadataIndex` alone — by name, at the end of a path (`'Ответственный/Ref_Key'`), tabular rows in `any()` / `all()` included; a virtual table queried as `query('Register_X/SliceLast()')` is typed by its row type (`client.register(set)` takes its `filter` as a raw OData string). A value of another kind is an `InvalidArgumentError`. For a computed operand the schema does not type, wrap a GUID in `guid()`:

```ts
import { guid } from '@1c-odata/client/filter'

client.query<{ Ref_Key: string }>('Catalog_Валюты').filter((f) => f.Ref_Key.eq(id)) // Ref_Key eq guid'…'
client
  .query<{ Идентификатор: string }>('InformationRegister_ОбработчикиОбновления')
  .filter((f) => f.Идентификатор.eq(guid(id))) // Идентификатор eq guid'…'
```

With a runtime index (previous section) you can also introspect the base: `Object.keys(client.metadataIndex.entitySetToType)` lists every entity set.

## Error handling

Every error the library throws extends `ODataError`. Catch broadly with `instanceof ODataError`, narrow with a subclass:

```ts
import { ODataError, HTTPError, BusinessError, ConcurrencyError, TimeoutError, ValidationError } from '@1c-odata/client'

try {
  await client.entity('Document_Заказ', key).patch({ Проведен: true }, { expectVersion })
} catch (e) {
  if (e instanceof ConcurrencyError) {
    // optimistic-concurrency guard tripped: DataVersion changed — refetch and retry
  } else if (e instanceof BusinessError) {
    console.error(`1С business rule: ${e.code} ${e.odata?.message}`) // HTTP 500, code "-1"
  } else if (e instanceof TimeoutError) {
    console.error(`timed out after ${e.timeoutMs}ms`)
  } else if (e instanceof HTTPError) {
    console.error(`HTTP ${e.status} ${e.statusText} (${e.errorFormat})`)
  } else if (e instanceof ValidationError) {
    console.error(e.issues) // only with validateOnWrite — thrown before any HTTP request
  } else if (e instanceof ODataError) {
    console.error(`${e.name}: ${e.message}`, e.request) // request is { method, url } — never headers
  }
}
```

Narrow before broad: `ConcurrencyError` / `BusinessError` / `PermissionError` extend `HTTPError`, so check them first. Caller-supplied `AbortSignal` aborts are rethrown unchanged — the native `AbortError`, or the reason you passed to `abort(reason)` — and never retried; library-issued timeouts surface as `TimeoutError`. An exception thrown by one of your hooks is rethrown unchanged too, and never retried (an `onError` that rethrows the error it was given leaves it the library's). The full hierarchy and field-level guarantees are in [`STABILITY.md`](./STABILITY.md#error-contract).

A write guarded by `expectVersion` (`patch` / `put` / `delete` / `writeStream`, `markForDeletion`) is sent once and never retried, whatever `retry` policy the client or the call carries — only the GET that reads the version retries. A retried write would land after a pause in which someone else may have changed the record, overwriting that change unchecked. So a `503` on such a write reaches you as an `HTTPError` (a dropped connection as a `NetworkError`, a timeout as a `TimeoutError`): read the record again and decide whether to write once more with its new `DataVersion`. The check and the write are still two requests — 1С ignores `If-Match` — so a change made between them is not caught: the guard narrows the window, it does not close it.

The GET that reads the version asks for `DataVersion` alone (`$select=DataVersion`) and carries the handle's `withHeader()` headers, as the write does — a write under another `Authorization` is checked under it too, and `writeStream()` sends them like any other write (`1C_OData-DataLoadMode` among them). `expectVersion` is for objects with a `DataVersion` — catalogs, documents, …: on a type without one (a register record) 1С refuses that `$select`, and the call fails with its `HTTPError` 400 before the write.

## Reading by pages

`stream()` yields the rows of a query one by one, `pages()` an array per request; both read by `$skip` / `$top` (1С pages by offset only) and end on an **empty** page — a short page mid-set is no end. `.top(N)` caps the read, `.skip(K)` is where it starts, `pageSize` (default 100) the rows per request; `timeout` is per request, `signal` the whole read's budget. A query with `withCount()` is refused (`$inlinecount` makes 1С ignore `$skip` / `$top`) — the count is `count()`'s.

```ts
for await (const page of client.query<Row>('Catalog_Номенклатура').filter((f) => f.IsFolder.eq(false)).pages({ pageSize: 1000 })) {
  await save(page)
}
```

An offset read of a set written meanwhile can skip or repeat rows. **`consistency: 'checked'`** reads it whole or fails:

```ts
for await (const page of client.query<Row>('Catalog_Номенклатура').pages({ pageSize: 1000, consistency: 'checked' })) {
  await save(page)
} // a ConsistencyError (reason 'shift' | 'count' | 'rows') where the set changed while it was read — or, reason 'rows',
//   where a server answers pages shorter than asked (a page of its anchor alone ends the read); 1С does not
```

- The read is ordered by the rows' key (`EntitySchema.key` — a catalog's `Ref_Key`, a register's record set's `Recorder`, `Recorder_Type`); an `orderBy()` or `select()` of your own must name every key field.
- The set's `$count` (its `$filter` alone) is taken before the first page and after the last; every page after the first opens with the last row read (its anchor) — that row not there, the page boundary moved; a page of that row alone ends the read.
- **Guarantee:** every row that existed through the whole read is handed out exactly once, else a `ConsistencyError` (`counted`, `countedAfter`, `distinct`, `duplicates`, `expected`). The rows handed out before it stand as read — read again, or refuse them. The one change no offset read tells: a row crossing the cursor (a change of a field the read is ordered by — never with the default order by the key) offset by another change before the cursor between the same two pages.
- **A register's virtual table** (#390): an accumulation register's `Balance` / `Turnovers` / `BalanceAndTurnovers` with `Dimensions=` are read by the dimensions they name — the client takes the key from the path (`D_Key`, `D`, or `D` + `D_Type` by the row's schema). Without `Dimensions=`, or on an accounting register (its rows grouped by account and subconto too), name every field the rows are grouped by in `key` — the EDMX does not tell dimensions from resources; the rows are then told apart whole, so a key that leaves one out never loses a row unseen. 1С takes no `Periodicity`, so no period is part of the key.

  ```ts
  client.query("AccumulationRegister_ТоварыНаСкладах/Balance(Dimensions='Номенклатура,Склад')").pages({ consistency: 'checked' })
  client.query('AccumulationRegister_ТоварыНаСкладах/Balance()').pages({
    consistency: 'checked',
    key: ['Номенклатура_Key', 'Характеристика_Key', 'Назначение_Key', 'Склад_Key', 'Помещение_Key', 'Серия_Key'],
  })
  ```

- Any other path whose rows have no key — another virtual table, a tabular part — is refused before any request.
- **Cost:** two `$count` requests and one row more per page, and 1С sorts the set for every page — about 2.3–2.7 s a page on a 30 000-record `_RecordType` whatever the page's size (УТ 11.5, measured): on a large set take a large `pageSize`.

A page whose reply departs from the schema and is not settled by a refresh ends the read with a `SchemaMismatchError` whose `offset` is that page's `$skip`; the pages before it were handed out.

## Registers

`client.register(set)` is a typed facade over 1С register virtual tables — balances, turnovers, and slices. Turnover-style tables take a `{ from, to }` period **range** (mapped to `StartPeriod` / `EndPeriod`); `balance()` and slices take a single `Period` point. Every method accepts an optional trailing `ReadFiOptions` (`top` / `skip` / `orderBy` / `select` / `filter` + per-call `signal` / `timeout` / `retry`) and returns the rows directly (`Promise<R[]>`):

```ts
// AccumulationRegister — stock balance at a date, turnovers over a range
const balance = await client
  .register('AccumulationRegister_ТоварыНаСкладах')
  .balance({ Period: new Date('2025-01-01') }, { top: 100 })

const turnovers = await client
  .register('AccumulationRegister_ТоварыНаСкладах')
  .turnovers({ Period: { from: new Date('2025-01-01'), to: new Date('2025-12-31') } })

// InformationRegister — last slice at/before a date
const prices = await client
  .register('InformationRegister_ЦеныНоменклатуры')
  .sliceLast({ Period: new Date('2025-06-01') })

// AccountingRegister — debit/credit turnovers over a range
const drcr = await client
  .register('AccountingRegister_Хозрасчетный')
  .drCrTurnovers({ Period: { from: new Date('2025-01-01'), to: new Date('2025-03-31') } })
```

On the aggregating tables (`balance`, `turnovers`, `balanceAndTurnovers`, `drCrTurnovers`) `select` **may** also roll the result up server-side — 1С summing the resources over the selected dimensions only — but whether it does depends on the 1С configuration: on БП 3.0 `AccountingRegister_Хозрасчетный` turnovers the example below returns one row per account (45 rows instead of 178 in one test base), while on УТ 11.5 `AccumulationRegister_ТоварыНаСкладах` balance the rows come back un-rolled, one per full set of dimensions, for the caller to sum — and the count (`count: true`) still counts them rolled up, so it can fall short of the rows. On slices and `recordsWithExtDimensions` `select` only picks fields. `filter` is a raw OData `$filter` on the resulting rows — unlike `Condition` / `AccountCondition`, which restrict the records the table is computed from:

```ts
// Where 1С rolls up (БП 3.0): one row per account instead of one per account × ext-dimension × balanced account
const byAccount = await client.register('AccountingRegister_Хозрасчетный').turnovers(
  {
    // January 2026 in server time (Europe/Moscow): spell the offset so the bounds don't depend on the host's zone
    Period: { from: new Date('2026-01-01T00:00:00+03:00'), to: new Date('2026-01-31T23:59:59+03:00') },
    AccountCondition: "Account_Key eq guid'…'",
  },
  { select: ['Account_Key', 'СуммаTurnoverDr', 'СуммаTurnoverCr'], filter: 'СуммаTurnoverDr gt 100000' },
)
```

A big table is paged by 1С itself: `skip` + `top` read one page, and `count: true` adds the total row count — a parallel request to the table's `/$count` with the same `$filter` and `$select` — so the method resolves to `{ value, count }` instead of the bare rows. `orderBy` sorts on the server, so with `top` it gives a top-N; without it the rows come in 1С's own order, which 1С does not promise to keep from call to call. 1С computes the whole virtual table for each request, so each page of a big table costs that time (a deep `skip` more than the first page) — but only the page travels:

```ts
// Page 3 of 50 rows, largest debit turnover first, with the total
const { value, count } = await client
  .register('AccountingRegister_Хозрасчетный')
  .turnovers(
    { Period: { from: new Date('2026-01-01T00:00:00+03:00') } },
    { orderBy: [{ field: 'СуммаTurnoverDr', dir: 'desc' }], skip: 100, top: 50, count: true },
  )
```

Also available: `balanceAndTurnovers`, `sliceFirst`, `extDimensions`, `recordsWithExtDimensions`, plus `recordsets()` / `records()` for the raw record sets — see [`packages/client/src/register.ts`](./packages/client/src/register.ts).

## Network configuration

TLS verification, HTTP proxy, and corporate CAs are configured **process-wide** via Node env vars / CLI flags — or **per client** through your own `fetch` (below):

```bash
export NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem
export NODE_USE_SYSTEM_CA=1                  # or `node --use-system-ca` — trust the OS certificate store
export HTTP_PROXY=http://user:pass@corp-proxy.example.com:8080
export HTTPS_PROXY=$HTTP_PROXY
export NO_PROXY=localhost,127.0.0.1
export NODE_USE_ENV_PROXY=1                  # or `node --use-env-proxy app.js`
export NODE_TLS_REJECT_UNAUTHORIZED=0        # DEV ONLY — never in production
```

A 1С server behind a certificate from a corporate / Active Directory CA fails TLS verification in Node unless that CA is trusted: point `NODE_EXTRA_CA_CERTS` at the CA's PEM, or set `NODE_USE_SYSTEM_CA=1` to use the OS certificate store, where a domain-joined machine usually already has it. A `NetworkError` names the underlying cause — e.g. `Network error: fetch failed (UNABLE_TO_GET_ISSUER_CERT_LOCALLY: unable to get local issuer certificate)`, `ENOTFOUND`, `ECONNREFUSED` — and the original error stays in `error.cause`.

For TLS-inspecting proxies (Zscaler, Netskope), combine `NODE_EXTRA_CA_CERTS` (the inspector's CA) with the proxy env vars. For the MCP server these variables go in the `env` block of its entry in the MCP client's config, since the client launches it without your shell profile — see [`packages/mcp/README.md`](./packages/mcp/README.md). 
**Per client.** Where clients of one process need different network settings — a proxy for one base only, a corporate CA or a client certificate (mTLS) per tenant, connection limits — give each its own `fetch` (`ClientOptions.fetch`) carrying an undici dispatcher:

```ts
import { Agent, ProxyAgent } from 'undici' // an undici whose major matches Node's own
const viaProxy = new ProxyAgent({ uri: 'http://corp-proxy.example.com:8080', requestTls: { ca: corpCa } })
const mtls = new Agent({ connect: { ca: corpCa, cert, key } })

const a = new ODataV3Client({ ...optsA, fetch: (url, init) => fetch(url, { ...init, dispatcher: viaProxy } as RequestInit) })
const b = new ODataV3Client({ ...optsB, fetch: (url, init) => fetch(url, { ...init, dispatcher: mtls } as RequestInit) })
```

The function is called as `fetch(url, init)` and must honour `init.signal` (the timeout and aborts ride on it); it is also the way to stub the network in tests without a global mock. A client without one uses `globalThis.fetch` and the process-wide settings above.

**Credentials in logs.** The client keeps the `Authorization` header in a private field — printing the client never shows it — and scrubs it, its credentials and (for `Basic`) the decoded `user:password` and password out of `HTTPError` / `NetworkError` text a server or proxy echoed back (`[redacted]`). It does reach your hooks: `RequestEvent.headers` carries `Authorization`, and `ResponseEvent.body` is the body as it came — an echo of the credentials included, which `consoleHook({ logBodies: true })` logs — so mask both in a hook that logs them.

## Cross-platform setup

1С names are Cyrillic (`Document_РеализацияТоваровУслуг`), and so are the identifiers in code written against them. Once per project:

```text
# .gitattributes
* text=auto eol=lf
*.ts text working-tree-encoding=UTF-8
```

On macOS: `git config --global core.precomposeunicode true`. On Windows: `chcp 65001` for UTF-8 terminal output.

## Development

Requirements: Node 24.18+ (LTS Krypton), pnpm 10+.

```bash
pnpm install
pnpm turbo build
pnpm turbo test:unit
pnpm turbo typecheck
pnpm biome ci .
```

Integration testing against live 1С bases — see [`snapshots/README.md`](./snapshots/README.md). Test layers (unit / offline integration / live / write) are gated independently by CI in [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

## Reference

- [`STABILITY.md`](./STABILITY.md) — semver policy, public API surface, error/connection contracts
- [`MIGRATION.md`](./MIGRATION.md) — every breaking change of 0.14, with "0.13" / "0.14" examples
- [`docs/1c/markdown/`](./docs/1c/markdown) — vendor documentation snapshot (Russian) for the 1С OData V3 dialect

## License

[MIT](./LICENSE)
