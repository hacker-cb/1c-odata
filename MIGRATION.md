# Migrating from 0.15 to 0.16

0.16 ([epic #409](https://github.com/hacker-cb/1c-odata/issues/409)) breaks nothing that worked; one thing refused before now works, and a filter written around it should change.

## A filter compares a composite field by the value's type

0.15 reads a field of composite type by its `<P>_Type` — `true`, a number, a `OneCDateTime` — but its filter compared the field as the EDMX declares it, a quoted string, and refused such a value. 0.16 writes the value by its own type ([#402](https://github.com/hacker-cb/1c-odata/issues/402)):

| value | 0.15 | 0.16 |
|---|---|---|
| `true` / `false` | `InvalidArgumentError` | `Значение eq true` |
| `5`, `1.5`, `5n` | `InvalidArgumentError` | `Значение eq 5`, `eq 1.5`, `eq 5` |
| `OneCDateTime`, `Date` | `InvalidArgumentError` | `Значение eq datetime'2026-01-15T00:00:00'` (a `Date` by its clock in `serverTimezone`) |
| `'true'`, `'1.5'`, any string | `Значение eq 'true'` | unchanged — a string is never read for a number or a date by its look |

```ts
// 0.15 — the text of the value, which 1С matches with no Edm.Boolean row
client.query<Row>('Catalog_Номенклатура_ДополнительныеРеквизиты').filter((f) => f.Значение.eq('true'))
// 0.16 — the value itself: matches the rows whose Значение_Type is Edm.Boolean and value true
client.query<Row>('Catalog_Номенклатура_ДополнительныеРеквизиты').filter((f) => f.Значение.eq(true))
```

- **Measured:** on a base with 1200 rows whose `Значение_Type` is `Edm.Boolean`, `Значение eq true` matches all of them and `Значение eq 'true'` none. A filter by the text of a boolean (`eq('true')`) never matched — replace it with `eq(true)`. A literal of a type the field's rows do not hold matches no row, with no error.
- **`decimalMode` / `int64Mode` `'string'`:** a numeric composite value reads as text there (`'1.50'`), and text compares as a string — compare it as a number: `f.Значение.eq(Number(v))`, or `BigInt(v)` for an integer past `Number`'s range. `Number(v)` holds about 15 significant digits: a decimal longer than that (`'12345678901234567.89'`) has no exact form in the DSL yet — compare it through `raw()`.
- **Ordering comparisons** (`gt`, `ge`, `lt`, `le`) are typed for a composite field now (its type mixing scalar families, as above); narrow them by the type so they read values of that type alone: `and(f.Значение_Type.eq('Edm.Double'), f.Значение.gt(5))`.
- **Refused:** an object, `NaN`, an invalid `Date`, and `guid()` — a reference is still compared with `raw("<P> eq cast(guid'…', '<Type>')")`.
- **A filter kept across a schema refresh** that makes a field composite (or plain) is refused as built by another schema, like one whose field changed type — build it again.

# Migrating from 0.14 to 0.15

0.15 ([epic #393](https://github.com/hacker-cb/1c-odata/issues/393)) breaks one thing: the value of a field of composite type.

## A field of composite type reads by its `<P>_Type`

1С declares a field of composite type as two `Edm.String` properties — the value `<P>` and `<P>_Type`, the name of the value's actual type (docs 17.4). 0.14 read `<P>` as the string the EDMX declares; 0.15 reads it by the type its row names in `<P>_Type` ([#389](https://github.com/hacker-cb/1c-odata/issues/389)) — 1С's explicit statement of the type, never a guess from the value:

| `<P>_Type` | 0.14 | 0.15 |
|---|---|---|
| `Edm.Boolean` | `"true"` | `true` |
| `Edm.Int16` / `Int32` / `Int64` | `"123"` | `123` — in the type's range, by `int64Mode` |
| `Edm.Double` / `Decimal` | `"123.45"` | `123.45` — strictly, by `decimalMode` |
| `Edm.DateTime` | `"2026-01-15T00:00:00"` | a `OneCDateTime` (the empty date `null`) |
| `Edm.String`, `Edm.Guid` | a string | a string |
| an entity type of the schema (`StandardODATA.Catalog_X`) | the GUID string | the GUID string, its form checked |
| an enumeration of the schema | the member's name | the member's name |
| `StandardODATA.Undefined` | the string 1С sent (`""`) | `null` |
| a type the schema does not hold, or no `<P>_Type` in the row | a string | a string, as before |

```ts
// 0.14
const flag = row.Значение === 'true'
// 0.15
const flag = row.Значение === true // Значение_Type: 'Edm.Boolean'
```

- **Types of your own:** a composite field is `string | boolean | number | bigint | OneCDateTime | null` now; narrow it by its `<P>_Type`.
- **A value that does not read by its `<P>_Type`** (`"abc"` beside `Edm.Boolean`, a fraction a `number` does not hold) is a `ParseError` naming the field, the type and the value. A fractional value that must stay exact takes `decimalMode: 'string'`, as any fractional field does.
- **A `$select` naming `<P>`** now brings its `<P>_Type` too, so the value reads typed whatever is selected.
- **Writes** take the typed value and send it as the string 1С expects, by the `<P>_Type` of the same body: `{ Значение: true, Значение_Type: 'Edm.Boolean' }` goes as `"Значение": "true"`. The string itself is still taken (`"true"`, `"123.45"`). Without `<P>_Type` in the body only a string may be written — anything else is an `InvalidArgumentError`. How 1С takes a written composite value comes from its documentation; it was not checked by writing to a base.
- **A composite key** (`Recorder`, a composite dimension) takes the typed value a read gave and writes it as its text by the key's `<P>_Type`; a row read back keys itself as before.
- **Filters are unchanged:** a composite field is compared with a string, quoted (`f.Значение.eq('true')`) — a typed value a read gave (`true`, a `OneCDateTime`) is refused there: pass its text. *0.16 takes the typed value — see [Migrating from 0.15 to 0.16](#migrating-from-015-to-016).* A reference is compared with `cast()`: `raw("Договор eq cast(guid'…', 'Document_X')")` — 1С answers a comparison with `guid'…'` with no rows.
- **`@1c-odata/mcp`** shows the typed values (`true`, `123.45`, the date-time's wire text) where it showed strings.

# Migrating from 0.13 to 0.14

0.14 rebuilds the data model once ([epic #357](https://github.com/hacker-cb/1c-odata/issues/357)): **the schema is required**, 1С's own types get their own representation, and code generation is gone. This guide gathers every breaking change of the release in one place, with "0.13" / "0.14" examples. The release notes — one entry per change, in the packages' changelogs ([`@1c-odata/client`](https://github.com/hacker-cb/1c-odata/blob/master/packages/client/CHANGELOG.md), [`@1c-odata/mcp`](https://github.com/hacker-cb/1c-odata/blob/master/packages/mcp/CHANGELOG.md)) — carry the details; [STABILITY.md](./STABILITY.md) carries the contract.

Follow the sections in order, or start from the [checklist](#10-checklist) at the end.

## 0. At a glance

| Change | Who it touches | Section | PR |
|---|---|---|---|
| `@1c-odata/metadata` merged into `@1c-odata/client`; `@1c-odata/cli` (codegen) removed | everyone | [1](#1-packages) | [#361](https://github.com/hacker-cb/1c-odata/pull/361), [#366](https://github.com/hacker-cb/1c-odata/pull/366) |
| No client without a schema: `createClient(conn)`, or `metadataIndex` required | everyone | [2](#2-creating-a-client-the-schema-is-required) | [#366](https://github.com/hacker-cb/1c-odata/pull/366), [#372](https://github.com/hacker-cb/1c-odata/pull/372) |
| Generated types gone — your own row types | codegen users | [3](#3-your-own-types-instead-of-generated-ones) | [#361](https://github.com/hacker-cb/1c-odata/pull/361) |
| `Edm.DateTime` reads as `OneCDateTime`; `dateMode` removed; numbers checked strictly | everyone reading dates or numbers | [4](#4-the-type-contract) | [#373](https://github.com/hacker-cb/1c-odata/pull/373), [#372](https://github.com/hacker-cb/1c-odata/pull/372) |
| Every name of a request checked against the schema (`UnknownSchemaNameError`) | everyone | [5](#5-requests-are-checked-against-the-schema) | [#374](https://github.com/hacker-cb/1c-odata/pull/374) |
| A reply that departs from the schema: one refresh, then `SchemaMismatchError`; `written` / `entityKey` on a write's errors | everyone | [6](#6-replies-that-depart-from-the-schema) | [#379](https://github.com/hacker-cb/1c-odata/pull/379), [#381](https://github.com/hacker-cb/1c-odata/pull/381), [#380](https://github.com/hacker-cb/1c-odata/pull/380) |
| `stream()` reads to the empty page; `pages()`; `consistency: 'checked'` | `stream()` users | [7](#7-reading-by-pages) | [#382](https://github.com/hacker-cb/1c-odata/pull/382) |
| `ClientOptions.fetch`; the `Authorization` header private; credentials scrubbed from errors | proxy / TLS setups, tests, logging | [8](#8-network-and-credentials) | [#362](https://github.com/hacker-cb/1c-odata/pull/362) |
| MCP on a shared schema source with a file store | `@1c-odata/mcp` users | [9](#9-1c-odatamcp) | [#383](https://github.com/hacker-cb/1c-odata/pull/383) |

## 1. Packages

The packages are now `@1c-odata/client` and `@1c-odata/mcp`.

- `@1c-odata/metadata` is part of `@1c-odata/client` (which now depends on `fast-xml-parser`). 0.13 is its last version.
- `@1c-odata/cli` — the `1c-odata fetch` / `1c-odata generate` binaries, `defineCodegenConfig`, `@1c-odata/cli/codegen` — is no longer released. 0.13 is its last version.

```diff
- "@1c-odata/metadata": "^0.13.0",
- "@1c-odata/cli": "^0.13.0",
- "@1c-odata/client": "^0.13.0",
+ "@1c-odata/client": "^0.14.0",
```

```ts
// 0.13
import { buildMetadataIndex, parseEdmx, fetchMetadataIndex } from '@1c-odata/metadata'
// 0.14
import { buildMetadataIndex, defaultSchemaSource } from '@1c-odata/client'
import { parseEdmx, fetchMetadataXml } from '@1c-odata/client/internal' // not semver-stable
```

Delete `1c-odata.config.ts` and the `generated/` directory. `computeClosure`, `linkTabularParts`, `groupFunctionImportsByEntitySet` and `KIND_TO_FOLDER` served the codegen's file layout and have no replacement.

## 2. Creating a client: the schema is required

Every value is read and written by the type the schema declares, so there is no client without one. The schema comes from the base's live `$metadata` through a `SchemaSource` (cached in memory per service root and user), from EDMX text, or from a stored index.

```ts
// 0.13 — a client without a schema, or one on the generated index
const client = new ODataV3Client(clientOptionsFromConnection(conn))
const client = createDynamicClient(conn, { timeout, client: { hooks } })

// 0.14
const client = await createClient(conn, { hooks }) // the schema from $metadata, kept in memory
```

- **`new ODataV3Client({ … })` needs `metadataIndex`** (`InvalidArgumentError`, `argument: 'opts.metadataIndex'`, without it). `clientOptionsFromConnection(conn)` no longer gives an index — add it:

  ```ts
  const client = new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex })
  ```

- **Where the index comes from:**
  - the live base — `await createClient(conn)`, or `(await defaultSchemaSource.get(conn)).index`;
  - EDMX text (a small fragment for tests, no live base) — `buildMetadataIndex(xml)` (it now takes the text; `buildMetadataIndex(parseEdmx(xml))` → `buildMetadataIndex(xml)`);
  - an index you stored yourself — `parseMetadataIndex(JSON.parse(text), path)`.
- **`loadMetadataIndex` is removed** (it read the codegen's `__metadata.json`): use one of the above. A missing file now throws `readFile`'s own error and broken JSON a `SyntaxError` — only a malformed index is a `MetadataError`.
- **`createDynamicClient` → `createClient`**, with the client's options (`timeout`, `retry`, `hooks`, `signal`, `fetch`, `validateOnWrite`) at the top level. Mind that `createDynamicClient`'s top-level `timeout` / `retry` applied to the `$metadata` download; in 0.14 those belong to the source: `createClient(conn, { schemaSource: new SchemaSource({ timeout, retry }) })`. Its `signal` ends this call's wait for the schema, not the download — shared by every caller, it goes on. Its `client` and `filter` options are refused.
- **`SchemaSource`** — one load at a time per base, freshness by age (`ttl`, default 24 h; 1С sends no cache headers), `refresh(conn, { ifOlderThan? })`, `peek`, `delete`, and an optional `SchemaStore` (async `get` / `set` of JSON text) to keep schemas between runs:

  ```ts
  const cache = new Map<string, string>() // or a file, a database, Redis…
  const schemaSource = new SchemaSource({
    store: {
      get: async (k) => cache.get(k),
      set: async (k, v) => {
        cache.set(k, v)
      },
    },
  })
  const client = await createClient(conn, { schemaSource })
  ```

- **`refresh(conn)` after the base changed** loads from 1С anew: an explicit call never takes a load whose request left for 1С before it (a background load past `ttl`, another caller's `get` begun before the change) — it waits that one out and starts its own ([#385](https://github.com/hacker-cb/1c-odata/pull/385)). The same holds for MCP's `refresh_metadata`. A refresh with `ifOlderThan` (the client's own, after a reply that departs from the schema) joins any load under way.

- **The data shape is the client's**, not the index's: `MetadataIndex.shape` is removed; pass `shape` to the client or put it in `Connection.shape`. `buildMetadataIndex(xml, { shape })` and `{ filter }` are refused.
- **A stored index from 0.13 is refused** by `parseMetadataIndex` (`MetadataError`, it carries `shape`) — build it again. The index format is now 4 (`INDEX_FORMAT_VERSION`): a `SchemaStore` entry of an older version is a miss and loads anew, and every fingerprint changes. An index carries each EntityType's key (`EntitySchema.key`).

## 3. Your own types instead of generated ones

The generated entity, enum and `Functions` types are gone. Declare the row types you read and pass them in — the filter DSL checks field names against them as before:

```ts
// 0.13 — generated
import type { Catalog_Валюты } from './generated/trade/catalogs'

// 0.14 — your own
interface Валюта {
  Ref_Key: Guid
  Code: string | null
  Description: string | null
}
const rows = await client.query<Валюта>('Catalog_Валюты').select('Ref_Key', 'Code', 'Description').get()
```

A `Functions` interface of your own goes to `createClient<F>()` / `ODataV3Client<F>`. Without a type, `UntypedEntity` gives the 1С system fields. An enum's members are in `client.metadataIndex.enums?.[name]?.members`.

## 4. The type contract

One rule per `Edm.*` type, the same on read, on write, in the filter DSL and in a composite key — by the type the schema declares, never by what a value looks like ([STABILITY.md, "The type contract"](./STABILITY.md#the-type-contract)).

**Dates — `OneCDateTime`.** An `Edm.DateTime` reads as a `OneCDateTime`: the base's clock, no zone. Its JSON is the wire text, so a date is never shifted by a time zone.

```ts
// 0.13 — a Date (dateMode: 'date'), or the wire string (dateMode: 'string')
const d: Date = row.Date
// 0.14
row.Date?.date        // '2026-01-15' — the day as 1С keeps it
row.Date?.toDate()    // the instant, by the client's serverTimezone
String(row.Date)      // '2026-01-15T10:30:00' — the wire text; toJSON() gives the same
OneCDateTime.isOneCDateTime(v) // instead of v instanceof Date
```

- The empty date `0001-01-01T00:00:00` reads as `null` — under `dateMode: 'string'` 0.13 gave its wire text; where you exported that text, write `row.Date?.toJSON() ?? ONEC_EMPTY_DATE` (not `String(row.Date)`, which gives `'null'`). Write `null` (or `ONEC_EMPTY_DATE`) for it.
- Writes, filters and keys take a `OneCDateTime`, its wire text or a `Date` (its clock in `serverTimezone`). A written `Date` loses its milliseconds (1С keeps whole seconds).
- **`dateMode` is removed.** `DataShape` is `{ int64Mode?, decimalMode? }`; a `shape` carrying `dateMode` is refused. Drop it — from `validateEntity`'s options too (`ValidateEntityOptions.dateMode` is removed): a `null` in a non-nullable `Edm.DateTime` is no issue there now, it writes the empty date.

**Numbers — checked, never rounded.**

- `Edm.Int64` past ±(2^53 − 1) is a `ParseError` under the default `int64Mode: 'number'` (0.13 rounded it). Use `int64Mode: 'bigint'`, or `'string'` for exactly the wire text.
- `Edm.Double` / `Single` / `Decimal` read as a `number` whose decimal value equals the text 1С sent (`1.10`, `1E2` pass; `12345678901234567.89` is a `ParseError`). The new `decimalMode: 'string'` gives exactly that text.
- Integer types are checked against their range; a value of another JSON type than its field's is a `ParseError` on read and an `InvalidArgumentError` on write and in a filter.

```ts
const client = await createClient({ ...conn, shape: { int64Mode: 'string', decimalMode: 'string' } })
```

**Filters and keys by the field's type.** A string compared with an `Edm.Guid` field is written `guid'…'`; one compared with an `Edm.String` field is quoted even where it looks like a GUID — the `*_Key` name guess is gone. For a computed operand the schema does not type, wrap a GUID in `guid('…')`. `EMPTY_GUID` is the empty reference.

## 5. Requests are checked against the schema

Before any request, the entity set or virtual table and every name of `$select` / `$orderby` / `$expand` and of the filter DSL are checked against the client's current schema. A name it does not hold is an **`UnknownSchemaNameError`** (an `InvalidArgumentError`) with where it is, the type it was looked for in, and similar names — and nothing is sent.

```ts
// 0.13 — 1С's 400 "Сегмент пути … не найден", or an empty result from a filter
// 0.14
try {
  await client.query('Catalog_Валюты').select('Наименованиее').get()
} catch (e) {
  if (e instanceof UnknownSchemaNameError) e.suggestions // ['Наименование', …]
}
```

- The schema is **not** refreshed for a request. A field the base gained is known after `SchemaSource.refresh(conn)`, a restart, or the schema's `ttl`; a client of `createClient` takes the source's new snapshot at its next call.
- A `raw()` filter and a virtual table's parameters (`Condition`, …) are not checked.
- `$expand=Type` on an accounting register's `ExtDimensions` (and `ExtDimensionType…` on `RecordsWithExtDimensions`) is refused — the EDMX links no subconto type to the row: select `Type_Key` and read `ChartOfCharacteristicTypes_*` by it.
- Writes: every field of a body must be in the schema, at any depth. Remove expanded navigations and `<P>_Expanded` from a row read with `$expand` before writing it back; write a reference as `<navigation>@odata.bind`.

## 6. Replies that depart from the schema

A reply carrying a data field the schema does not declare, or a value of another JSON type than its field's, means the base changed. The client refreshes its schema source once — not sooner than `refreshWindow` (default 60 s) after the last attempt; within it the schema held is read again — and reads **the same reply** again — no request is repeated; read so, `hooks.schemaRefreshed` is told with `cause: 'response'`. Otherwise it is a **`SchemaMismatchError`** (a `ParseError`) with `entitySet`, `fields`, `fingerprint` and, in a read by pages, `offset`. A client built with its index alone has no source and fails at once.

**The reply of a write.** Any `ParseError` reading the entity a `create()` / `patch()` / `put()` got back has `written: true` — the write was made, only its reply was lost — and `entityKey`: the call's own key, or for `create()` the reply's fields of the key the schema declares (a register's record set: `{ Recorder, Recorder_Type }`). An abort during the refresh keeps it (the abort its `cause`).

```ts
try {
  await client.entity('Document_Заказ').create(body)
} catch (e) {
  if (!(e instanceof ParseError && e.written)) throw e // 1С refused it, or the call failed: nothing was written
  // Do NOT repeat the create: 1С made the document. Read it by its key, after a refresh.
  await schemaSource.refresh(conn)
  if (e.entityKey !== undefined) await client.entity('Document_Заказ', e.entityKey).get()
}
```

The credentials sent are scrubbed out of what an error quotes of a reply — `HTTPError.message`, `.rawBody`, `.odata`, `.statusText`, a `NetworkError`'s message, a `ParseError`'s and a `SchemaMismatchError`'s message and fields — and a key read off a reply that quotes them is not handed on. A `cause` from the platform (or from a `fetch` of your own) is passed on unchanged: mind it before logging an error whole.

## 7. Reading by pages

```ts
// 0.13 — stream() ended on the first page shorter than pageSize
for await (const row of client.query<Row>('Catalog_X').stream({ pageSize: 500 })) …

// 0.14 — the same call reads to the empty page; pages() gives an array per request
for await (const page of client.query<Row>('Catalog_X').pages({ pageSize: 500 })) …

// a read checked whole
for await (const page of client.query<Row>('Catalog_X').pages({ pageSize: 500, consistency: 'checked' })) …
```

- **`stream()` ends on an empty page only** — a short page mid-set no longer ends it silently; a read whose last page is short makes one request more. Cap a read with `.top()`.
- **`withCount()` with `stream()` / `pages()` is refused** (`$inlinecount` makes 1С ignore `$skip` / `$top`); take the count from `count()`.
- **`consistency: 'checked'`** orders by the rows' key, takes `$count` before and after, opens every page after the first with the last row read, and throws a **`ConsistencyError`** (`reason`: `'shift'`, `'count'` or `'rows'`) where the set changed while it was read: every row that existed through the read is handed out exactly once, or the read fails — save a row crossing the cursor whose move another change before it offsets between two pages, which takes an `orderBy()` by a field that changes (keep a checked read ordered by the key where the full guarantee matters). A `reason: 'rows'` also comes, the set unchanged, from a server answering pages shorter than asked: a page of its anchor alone ends the read short of the window — 1С answers the rows asked for. The rows handed out before the error stand — read again or refuse them. An `orderBy()` / `select()` of your own must name every key field; a virtual table (no key) is refused. 1С sorts the set for every page — take a large `pageSize` on a large set.

## 8. Network and credentials

- **`ClientOptions.fetch`** — a client's own network: a proxy, a corporate CA, a client certificate through an undici dispatcher, or a stub in tests with no global mock. It serves `createClient`'s `$metadata` download too. Without it the client reads `globalThis.fetch` at each request, as before.

  ```ts
  const dispatcher = new ProxyAgent({ uri: 'http://proxy.corp:3128', requestTls: { ca } })
  const client = await createClient(conn, { fetch: (url, init) => fetch(url, { ...init, dispatcher } as RequestInit) })
  ```

- **The `Authorization` header is private.** `client.opts` (it was `@internal`) is gone, and nothing printing the client shows the credentials; keep your own `BasicAuth(...)` value if you need it. Hooks still see the header in `RequestEvent.headers` — mask it there if you log them. The client keeps a copy of its options: assign `metadataIndex` / `validateOnWrite` at construction.
- **A `signal` that is no `AbortSignal`** is an `InvalidArgumentError` before any request.

## 9. `@1c-odata/mcp`

Nothing to change in `config.json` or in how the server is started; what an agent sees changes.

- **Schemas survive a restart** ([#383](https://github.com/hacker-cb/1c-odata/pull/383)). The server's clients are `createClient` clients of one `SchemaSource`; each schema downloaded is kept in the data directory (`schemas/<sha256 of base URL + login>.json`, `0600`, fresh for 24 h), so a restart no longer downloads a base's 10+ MB `$metadata` again. A damaged file costs a download, never a call; deleting the directory is always safe.
- **`refresh_metadata`** loads the connection's schema from 1С now (never from the file), replacing it in memory and on disk. Changing a connection's `shape` or password keeps the schema (it is kept per base URL and login; `set-credentials` still checks the new password against 1С), so the schema tools answer without asking 1С — a wrong password shows at the first data call. `1c-odata-mcp test <name>` always downloads `$metadata` and stores it.
- **Names the base does not have are refused before 1С** — a `select`, `expand`, `orderBy` or entity set the schema does not hold fails the tool call with similar names in the message, instead of 1С's 400 ([#374](https://github.com/hacker-cb/1c-odata/pull/374)).
- **A reply with a field the schema lacks** reloads the schema once (at most once a minute) and is read by the new one; where that does not settle it, the error says to run `refresh_metadata` or to leave the fields out with `select` ([#379](https://github.com/hacker-cb/1c-odata/pull/379)).
- **Values:** a date is output as its wire text `YYYY-MM-DDTHH:mm:ss` (it was the ISO instant `…Z`); `Edm.Int64` stays the wire string; fractional numbers stay numbers (`decimalMode: 'number'`), and one a `number` does not hold exactly fails the call, its message naming the field — set `decimalMode: 'string'` in the connection's `shape`, or leave the field out with `select`. A `dateMode` left in a stored `shape` is ignored ([#373](https://github.com/hacker-cb/1c-odata/pull/373)).
- **`describe_entity`** reads the index alone: a navigation's `targetType` is the local type name (`Catalog_Валюты`, was `StandardODATA.Catalog_Валюты`), with `collection: true` where its `$expand` brings a collection; a register's virtual-table rows show the navigations the index derives for them.
- **`@1c-odata/mcp/internal`** (an alternate host; not semver-stable): `PoolEntry` is `{ name, connection, client }` — the schema is `entry.client.schema`; `ReadPool.refresh(name)` loads from 1С and resolves to the entry, `ConnectionPool.forget(name)` drops the client; `ConnectionPoolOptions.fetchTimeout` → `schemas` (the source's `SchemaSourceOptions`); `FileSchemaStore` is exported; `ConnectionPool.abortDownloads()` aborts the source's downloads in flight.

## 10. Checklist

For a consumer moving a service (Nexus and the like) from 0.13 to 0.14:

1. **Dependencies:** drop `@1c-odata/metadata` and `@1c-odata/cli`, bump `@1c-odata/client` (and `@1c-odata/mcp`) to 0.14; change the imports ([1](#1-packages)).
2. **Clients:** `await createClient(conn, opts)`, or `{ ...clientOptionsFromConnection(conn), metadataIndex }`; a long-lived process keeps one `SchemaSource` (with a `SchemaStore` to survive restarts) and calls `refresh()` when the base's configuration changes ([2](#2-creating-a-client-the-schema-is-required)).
3. **Types:** replace generated types with your own row types; `Date` fields → `OneCDateTime | null`; drop `dateMode` ([3](#3-your-own-types-instead-of-generated-ones), [4](#4-the-type-contract)).
4. **Exact values:** choose `int64Mode: 'string'` or `'bigint'` where an `Edm.Int64` may pass 2^53, and `decimalMode: 'string'` where a fractional value must stay exact ([4](#4-the-type-contract)).
5. **Errors:** catch `UnknownSchemaNameError` for a name the schema lacks, `SchemaMismatchError` for a base that changed under you ([5](#5-requests-are-checked-against-the-schema), [6](#6-replies-that-depart-from-the-schema)).
6. **Writes:** check `err.written` before repeating a `create()` / `patch()` / `put()` whose reply failed to read; read the entity by `err.entityKey` instead ([6](#6-replies-that-depart-from-the-schema)).
7. **Provenance:** record which schema a read ran under — `client.schema.fingerprint` read just before the call (a call is built and read by the snapshot it starts with), and `hooks.schemaRefreshed` with `cause: 'response'` for the rare call whose reply moved the client to a newer one ([2](#2-creating-a-client-the-schema-is-required), [5](#5-requests-are-checked-against-the-schema)).
8. **Paging:** review `stream()` calls (one request more at the end; `withCount()` refused); use `pages({ consistency: 'checked' })` where a read must be whole ([7](#7-reading-by-pages)).
9. **Tests:** build the index from a small EDMX fragment (`buildMetadataIndex(xml)`) declaring the sets and fields a test touches — no live base, no 15 MB snapshot — and pass a stub as `ClientOptions.fetch` instead of a global mock ([2](#2-creating-a-client-the-schema-is-required), [8](#8-network-and-credentials)).
