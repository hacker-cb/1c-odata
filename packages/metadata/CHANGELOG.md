# @1c-odata/metadata

## 0.13.0

### Minor Changes

- [#339](https://github.com/hacker-cb/1c-odata/pull/339) [`bbe1bdb`](https://github.com/hacker-cb/1c-odata/commit/bbe1bdba7274b2e7490e967319fb215ec79ab306) Thanks [@hacker-cb](https://github.com/hacker-cb)! - An accounting register's dimension split by side is read with its own schema when an `$expand` brings it into a virtual table row ([#330](https://github.com/hacker-cb/1c-odata/issues/330)). The register's `<type>_RecordType` declares such a dimension only as a pair — `AccountDr` / `AccountCr`, `ВалютаDr` / `ВалютаCr`, `ПодразделениеDr` / `ПодразделениеCr` — while its `_Balance` / `_Turnover` / `_BalanceAndTurnover` row holds the one `Account_Key`, and `query('AccountingRegister_Хозрасчетный/Balance()').expand('Account')` sends the chart-of-accounts entity under `Account` (checked live, БП 3.0; `$expand=AccountDr` is refused there with 400). The row got no navigation for it, so the expanded account, currency or department read schema-less: an `Edm.Int64` stayed the wire string, `Edm.DateTime` went by the heuristic.

  `buildMetadataIndex` (so `fetchMetadataIndex`, `createDynamicClient` and codegen's `__metadata.json`) now gives such a row the navigation `<X>` for its `<X>_Key` where the record type declares both `<X>Dr` and `<X>Cr`, they lead to the same target type, and it has no `<X>_Key` of its own (the pair never stands in for an `<X>` the record type declares). The name is the row's own `<X>_Key`, the pair a declaration; nothing else is derived from a name. A pair whose sides lead to different types, or one side alone, gives none; so do the `_Turnover` row's `BalancedAccount_Key`, `ВалютаBalanced_Key` and `ПодразделениеBalanced_Key` (no pair of that name) and the subconto tables' `Type_Key` / `ExtDimensionType…_Key` (no navigation to the subconto type declared) — those expanded entities still read schema-less. Measured on БП 3.0: 9 navigations more (`Account`, `Валюта`, `Подразделение` of `Хозрасчетный`'s `_Balance`, `_Turnover` and `_BalanceAndTurnover`), 421 in all; УТ 11.5 has no accounting register and is unchanged.

  **Migration:** regenerate `__metadata.json` (`1c-odata generate`) or refetch a cached index to get them — an older index still loads and reads those expanded dimensions schema-less, as before.

- [#313](https://github.com/hacker-cb/1c-odata/pull/313) [`fcdde12`](https://github.com/hacker-cb/1c-odata/commit/fcdde12fc50dccaeffc7a41a4ef88e98ba27f0eb) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A service root with a query string or a fragment is refused ([#309](https://github.com/hacker-cb/1c-odata/issues/309)). Every request path — `/$metadata`, `/<EntitySet>`, `/$count` — is appended to `baseUrl` as a string, so `http://host/base/odata/standard.odata/?x=1` sent `…/standard.odata/?x=1/$metadata`: the request went elsewhere and failed with an unclear error. `validateConnection` (and so `1c-odata` `loadConfig` and the MCP server's connections) accepted such a root, and `parseConnectionUrl` kept the query in `baseUrl` (dropping a fragment silently).

  Now `validateConnection`, the `ODataV3Client` constructor and `fetchMetadataXml` (so `fetchMetadataIndex` and `createDynamicClient`) throw an `InvalidArgumentError` (`argument`: `baseUrl` / `opts.baseUrl`) for a `baseUrl` with a `?` or `#` anywhere — an empty `?` or `#` included — and `parseConnectionUrl` does the same for its URL (`argument: 'url'`). The message carries no part of the URL. `normalizeBaseUrl` stays a plain trim.

  Migration: drop the query and fragment from the service root — 1С's OData root (`http://host/<base>/odata/standard.odata`) takes neither. A root with a non-empty query never reached the right address; an empty `?` or a fragment, which `parseConnectionUrl` used to drop, is refused now too. A reserved character inside the credentials of a `parseConnectionUrl` URL is percent-encoded (`%3F` for `?`, `%23` for `#`). An MCP connection saved with such a root stops loading: remove it (`1c-odata-mcp remove <name>`) and add it again under its clean URL, with its password.

  Also: `parseConnectionUrl` refuses credentials that are not valid percent-encoding (a bare `%`) with an `InvalidArgumentError` (`argument: 'url'`) — it threw a raw `URIError`.

- [#347](https://github.com/hacker-cb/1c-odata/pull/347) [`45c12e5`](https://github.com/hacker-cb/1c-odata/commit/45c12e5e2b5e8d32616f991bb3ab9d881c462bdc) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Generation fails loudly where it used to produce a broken or stale target ([#344](https://github.com/hacker-cb/1c-odata/issues/344)).

  - `parseEdmx` (so `fetchMetadataIndex`, `createDynamicClient` and `1c-odata generate`) refuses an `EntityType`, `PropertyRef`, `NavigationProperty`, `ComplexType`, `EnumType` or its `Member`, `Association`, `EntitySet` or `FunctionImport` without a `Name` (or with an empty one), as it already did for a `Property` or a `Parameter` — and so a `NavigationProperty` without its `Relationship` / `FromRole` / `ToRole`, an `Association` `End` without its `Role` / `Type` / `Multiplicity`, an `EntitySet` without its `EntityType` — with a `MetadataError` naming the element and the attribute. Each became the string `"undefined"`: a declaration or a reference the EDMX never named.
  - `1c-odata generate` refuses, as the name of an entity, complex or enum type or a reference to one, what TypeScript refuses there (`class`, `string`, `undefined`, strict-mode `eval` / `arguments`, …) — `export interface class` does not compile — and the names generated files use for something else (`Date`, an `Edm.DateTime` in `dateMode: 'date'`; `Guid`, `Entity`, `ValueStorage`, `Functions`, `Promise`), which such a type would shadow; it names them like any other name that is not a 1С identifier.
  - `writeFiles` refuses, before writing anything, a path segment Windows opens as a device whatever its extension (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`): `Catalog_CON` would have become `catalogs/CON.ts`.
  - `__metadata.json`, the cache marker that lets the next `generate` skip an up-to-date target, is removed first and written last, once every other file has landed, through a temporary file renamed over it (with `--metadata-only` the old one stays until the new one is whole): a write that failed left a marker over an incomplete set, and the next run skipped it as up to date; and an interrupted write no longer leaves `loadMetadataIndex` a truncated file.

  Every name of the УТ 11.5 and БП 3.0 snapshots passes; none of their paths is a device name.

  **Migration:** none for a 1С `$metadata`. A hand-made EDMX now refused — an element without its `Name` or a reference attribute, a type named `class` or `Date` (refused whatever `dateMode`) — is fixed in the EDMX.

- [#348](https://github.com/hacker-cb/1c-odata/pull/348) [`e0c77df`](https://github.com/hacker-cb/1c-odata/commit/e0c77dff8c58f8ff0fd59e3a6b1be430d4922298) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A connection is checked by one set of rules wherever it enters — `validateConnection`, the `ODataV3Client` constructor, `fetchMetadataIndex` / `createDynamicClient`, `buildMetadataIndex` ([#345](https://github.com/hacker-cb/1c-odata/issues/345)). Four values passed and broke later without a word; each now throws an `InvalidArgumentError` naming the field:

  - **Credentials in `baseUrl` at the constructor.** `new ODataV3Client({ baseUrl: 'http://u:p@host/…' })` was accepted, kept the URL with the password and handed it to the transport; only `validateConnection` refused it. The constructor now refuses it too (`argument: 'opts.baseUrl'`), with no part of the URL in the message. The constructor and `fetchMetadataXml` also refuse an `auth` that is no valid built header (`argument: 'opts.auth'` / `'auth'`) — a bare `{ username, password }` (a `parseConnectionUrl` result) sent `Authorization: undefined`, and a header holding a line break failed in the transport with an error quoting it: pass `BasicAuth({ username, password })`, or `clientOptionsFromConnection(conn)`.
  - **A fixed UTC offset for `serverTimezone`.** Node's `Intl` takes `'+03:00'`, `'+0300'`, `'-05'` as zones, so they passed; but an offset ignores daylight saving, and a base in a zone with DST read its summer `Edm.DateTime` values an hour off. Now refused with a hint (`argument: 'serverTimezone'`, `'opts.serverTimezone'` at the constructor). IANA names pass as before — `UTC`, `GMT` and the fixed-offset `Etc/GMT-3` (UTC+3, the sign inverted) among them. `fetchMetadataIndex` does not use the zone and still does not check it.
  - **A `:` in the user name.** Basic auth sends `user:password` and the server splits it at the first `:` (RFC 7617), so such a user got a 401 naming nothing. `validateConnection` and `connectionAuth` (`argument: 'auth.username'`), `BasicAuth` (`'username'`; it also refuses missing credentials, or a `username` or `password` that is not a string, which it encoded as `"undefined"`) and `parseConnectionUrl` — a `%3A` in the URL's user name (`'url'`) — now refuse it. A `:` in the password stays allowed.
  - **An unchecked `shape`.** `int64Mode: 'BigInt'` (a typo in JSON) left Int64 a string with no error, and `fetchMetadataIndex` / `buildMetadataIndex` baked it into the index, which `parseMetadataIndex` then refused on the next load. `shape` is now checked by the rule `parseMetadataIndex` applies — an object, `int64Mode` one of `'number' | 'bigint' | 'string'`, `dateMode` one of `'date' | 'string'` (`argument: 'shape.int64Mode'` / `'shape.dateMode'`, `'opts.shape…'` at the constructor) — by `fetchMetadataIndex` before the download. A `null` shape is still taken as none.

  Migration: write the zone of the 1С server by name (`'Europe/Moscow'`), not its offset; pass credentials as `auth` (or split a URL with `parseConnectionUrl`); a 1С user whose name holds a `:` cannot sign in over Basic auth — use another; fix a mistyped `shape` value.

  MCP (`@1c-odata/mcp`): a connection stored in the server's `config.json` is checked by these rules when it is used, so one with an offset `serverTimezone`, a `login` holding a `:` or a mistyped `shape` that loaded before is now refused with the field named (a `shape` that is no object at all the server still reads as none). Fix the entry: a zone name through `1c-odata-mcp add <name> --force` (or in `config.json`), a login through `1c-odata-mcp set-credentials`, a `shape` in `config.json` itself — `add` keeps the stored one. `set-credentials` and the MCP `set_credentials` tool now refuse a login with a `:` before saving it, and the interactive `add` asks for the timezone again on an offset instead of failing after the last answer — and no longer offers a stored offset to keep.

- [#288](https://github.com/hacker-cb/1c-odata/pull/288) [`7e7129d`](https://github.com/hacker-cb/1c-odata/commit/7e7129dde5374ec09c9c2c8fba490d6157507269) Thanks [@hacker-cb](https://github.com/hacker-cb)! - An entity an `$expand` brings is parsed with the schema of its own type, as the row is ([#283](https://github.com/hacker-cb/1c-odata/issues/283)). The index held no navigation properties, so the parser found no type for an expanded field and read the entity schema-less: under the default `int64Mode: 'number'` an `Edm.Int64` stayed the wire string (`"5"`, where codegen types the field `number`), a malformed one (`"12x"`) passed unchecked, `Edm.DateTime` went by the string heuristic alone, and a ValueStorage pair stayed flat.

  `buildMetadataIndex` (so `fetchMetadataIndex`, `createDynamicClient` and codegen's `__metadata.json`) now records each EntityType's navigation properties in a new optional field, `EntitySchema.navigation` — `{ [name]: { type, collection? } }`, `type` being the target's local name and `collection: true` only for a to-many end, which 1С never declares. Only a navigation whose target the index holds is written; the key goes after `valueStorages`, the rest of `__metadata.json` stays byte-for-byte as it was (+7–11 % in size for a full base). `parseMetadataIndex` / `loadMetadataIndex` refuse a malformed `navigation` with `MetadataError`; one naming a type the index lacks reads that expanded value schema-less instead of failing the index. `NavigationSchema` is exported as a type.

  The parser resolves an expanded field through it: an expanded entity, and each entity of an expanded collection, reads with its target's schema, exactly as a row does — `Edm.Int64` converted per `int64Mode` and, in `'number'` / `'bigint'`, refused when it is no 64-bit integer; `Edm.DateTime` converted by the schema and, in `dateMode: 'date'`, refused when it names no real date-time; an `Edm.String` that looks like a date left a string; ValueStorage grouped. The `'string'` modes pass values through untouched, as they do for the row.

  **Migration:** regenerate `__metadata.json` (`1c-odata generate`) or refetch a cached index to get the new behaviour — an index without `navigation` still loads and reads expanded entities schema-less, as before. With a new index, code that read an expanded `Edm.Int64` as a string gets a `number` (or `bigint`) now, and a reply whose expanded entity breaks its schema is a `ParseError`.

- [#305](https://github.com/hacker-cb/1c-odata/pull/305) [`e23ad6c`](https://github.com/hacker-cb/1c-odata/commit/e23ad6cce60dd7077cc4d4b521dd59ee111aefb8) Thanks [@hacker-cb](https://github.com/hacker-cb)! - The `$metadata` download retries a transient failure ([#304](https://github.com/hacker-cb/1c-odata/issues/304)). `fetchMetadataXml` made a single attempt, so a short outage of the base or a balancer's `503` failed `createDynamicClient`, `fetchMetadataIndex`, the MCP server's schema load and `1c-odata fetch` outright.

  - `fetchMetadataXml`, `fetchMetadataIndex` and `createDynamicClient` take a new option, `retry?: RetryPolicy | false`. Default: the new export `DEFAULT_METADATA_RETRY_POLICY` — `DEFAULT_RETRY_POLICY` from `@1c-odata/client` without `504`: up to 3 retries on a `NetworkError` (connection refused or reset, DNS, TLS) or a `502` / `503`, with pauses of up to 200, 400 and 800 ms (full jitter). `retry: false` makes a single attempt, as before; `retry: DEFAULT_RETRY_POLICY` retries `504` too.
  - Not retried, failing at once as before: a `TimeoutError`, a caller's abort, a non-EDMX body and every other status — `504` among them, a gateway that gave up waiting for a hung base. A `NetworkError` is retried however late it came: a connection reset after most of the body was read starts the download anew, so in the worst case it takes up to 4 × `timeout` (per attempt, 120 s by default) plus the pauses. The `signal` ends a pause between attempts at once, and no further attempt starts.
  - This differs from `ODataV3Client`, whose retries stay off until a policy is given, on purpose: the download is one idempotent GET at startup, and none of its callers configured retries. In `createDynamicClient` the top-level `retry` applies to the download only and `client.retry` to the returned client — neither inherits the other, so the client still makes no retries unless `client.retry` is set.

  Also in `@1c-odata/metadata`: the EDMX root check of `fetchMetadataXml` no longer backtracks exponentially: a non-EDMX body of a few dozen XML comments blocked the event loop (26 comments up to a second, 40 for hours) before it failed with `MetadataError`.

  **Migration:** none. To keep the old single attempt, pass `retry: false`.

- [#312](https://github.com/hacker-cb/1c-odata/pull/312) [`2ba7a2b`](https://github.com/hacker-cb/1c-odata/commit/2ba7a2b165ddd8bd834b0fbad5751eb56a592c8a) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A retry policy is checked before any request is made under it ([#308](https://github.com/hacker-cb/1c-odata/issues/308)). `requestWithRetry` stopped on `attempt >= maxRetries`, so `maxRetries: NaN` (or a field lost from an untyped spread) never stopped retrying a persistent `503` or network failure — the process hung in an endless loop of requests to 1С — and `retry: true` from plain JS failed the first retryable error with a `TypeError`.

  Now `ClientOptions.retry` is checked by the `ODataV3Client` constructor, and every policy a call retries under — `RequestOptions.retry` per call, the `retry` of the `$metadata` download (`fetchMetadataXml`, `fetchMetadataIndex`, `createDynamicClient`) — before the first attempt (`.raw()` and `readStream` make a single attempt and ignore `retry`, as before). The call keeps a copy of the policy it checked, so a caller changing the object meanwhile cannot unbound it. Anything but `false` or a whole `RetryPolicy` is an `InvalidArgumentError` whose `argument` names the field (`opts.retry.maxRetries`, `retry.jitter`…): `maxRetries` must be a non-negative integer (at most `Number.MAX_SAFE_INTEGER`); `initialDelayMs`, `maxDelayMs`, `backoffMultiplier` finite and non-negative; `retryableStatuses` an array of integers; `retryableMethods` an array of `GET` / `PUT` / `DELETE` / `PATCH` / `POST` (upper case — `'get'` never matched a request and is refused now); `jitter` `'full'` or `'none'`. `retry: true` is refused with a pointer to `DEFAULT_RETRY_POLICY`.

  Migration: a policy that passed before but breaks one of these rules now throws — fix the field the error names, or spread `DEFAULT_RETRY_POLICY` (`{ ...DEFAULT_RETRY_POLICY, maxRetries: 5 }`). Two values that used to mean something are refused too: `retry: null` is now an error — on the client it meant no retries (leave `retry` out instead, or pass `false` per call), on the `$metadata` download the default policy (leave `retry` out to keep it), and `maxRetries: Infinity`, which retried until success, is no integer (pass a large one and bound the call with a `signal`).

- [#323](https://github.com/hacker-cb/1c-odata/pull/323) [`6a712da`](https://github.com/hacker-cb/1c-odata/commit/6a712dacd43fcb80596a3bd1d7db5563905f3ad8) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A service root is checked whole before anything is sent to it ([#320](https://github.com/hacker-cb/1c-odata/issues/320)). After [#309](https://github.com/hacker-cb/1c-odata/issues/309) only a query string or a fragment was refused; the rest surfaced late and unclear:

  - whitespace at an end of `baseUrl` passed, and every request went to `…/standard.odata%20/$metadata` — a 404;
  - an `ftp:` or `file:` root passed, failing only at the first request as a `NetworkError`;
  - `fetchMetadataXml({ baseUrl: undefined })` from untyped code — and so `fetchMetadataIndex` / `createDynamicClient` with a connection lacking `baseUrl` — threw a bare `TypeError`;
  - `createDynamicClient(conn, { client: { retry } })` checked `client.retry` only after the `$metadata` download (up to `1 + maxRetries` attempts), naming it `opts.retry`;
  - the MCP server stripped credentials from a URL by rebuilding it, dropping a fragment or an empty `?`: `http://u:p@host/…/standard.odata#x` was saved, the same root without `u:p@` refused.

  Now `validateConnection` (so `1c-odata` `loadConfig` and the MCP server's connections), the `ODataV3Client` constructor and `fetchMetadataXml` throw an `InvalidArgumentError` naming the field (`baseUrl` / `opts.baseUrl`) for a root that is not a non-empty string, is not an `http:` / `https:` URL, has whitespace or a control character at either end, or carries `?` or `#`. The message carries no part of the URL. The constructor now also refuses a `baseUrl` that is no URL at all (it failed at the first request).

  Where whitespace at the ends is an error and where it is not:

  - an error in `validateConnection`, the `ODataV3Client` constructor and `fetchMetadataXml` — they use the string as written;
  - not in `parseConnectionUrl`, for what the URL parser drops there — spaces, tabs, newlines, other C0 controls: `baseUrl` is rebuilt from the parsed parts, so `parseConnectionUrl(readFileSync(…, 'utf8'))` with a trailing newline works as before. A no-break space or a BOM at an end, which the parser keeps and percent-encodes into the path, is refused there too. Its other checks are the same as above: an `ftp:` URL is refused (`argument: 'url'`);
  - not in the MCP server: `1c-odata-mcp add` and `add_connection` trim the URL they are given, as before, and a hand-written `config.json` base URL is now trimmed on load too.

  `createDynamicClient` checks `client.retry` — named `client.retry…` — before the download, and `fetchMetadataIndex` the root before the auth. The MCP server strips only the userinfo now, keeping a query or fragment as written, so such a root is refused with credentials or without. `normalizeBaseUrl` stays a plain trim of trailing slashes.

  Migration: fix a root these checks refuse — drop the whitespace, use `http:` / `https:`. An MCP connection whose hand-written `config.json` base URL carries credentials and a query or fragment stops loading: delete the query or fragment from that URL in `config.json`, and where the connection then reports no password, set it again (`1c-odata-mcp set-credentials <name>`). `@1c-odata/client/internal`'s `assertBareBaseUrl` is replaced by `assertServiceRoot(url, argument, { edgeWhitespace?, hint? })`.

- [#294](https://github.com/hacker-cb/1c-odata/pull/294) [`f433f82`](https://github.com/hacker-cb/1c-odata/commit/f433f820d62bf16f5af7f3d43ded47e8ed21148f) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A ValueStorage in a tabular part's row arrives as `{ contentType, base64Data }` (or `null`), as codegen types it ([#290](https://github.com/hacker-cb/1c-odata/issues/290)). `buildMetadataIndex` listed `valueStorages` for EntityTypes only, while 1С declares storages in tabular row types too (`<Doc>_<Part>_RowType`, a ComplexType — 86 of them in УТ 11.5, 314 tabular parts with one in БП 3.0); the parser reads a row by that type, so its halves stayed flat — and under `nometadata` the `_Type` never came ([#289](https://github.com/hacker-cb/1c-odata/issues/289)).

  - `buildMetadataIndex` (so `fetchMetadataIndex`, `createDynamicClient` and codegen's `__metadata.json`) lists `valueStorages` for ComplexTypes too — `__metadata.json` gains the key on those row types, nothing else changes.
  - A read asks for `minimalmetadata` ([#289](https://github.com/hacker-cb/1c-odata/issues/289)) where a tabular part with a storage comes back: an empty `$select`, `*` (not `**`, which leaves tabular parts out), the part named bare or with `/*` / `/**`, or `<Part>/<base or half>`.
  - A `$select` of `<Part>/<base>` is written as its two halves ([#286](https://github.com/hacker-cb/1c-odata/issues/286)) — through an untyped query: a codegen-typed `select()` takes the entity's own keys, the part (`Товары`) among them, not a path.

  Codegen's types do not change: a tabular row was already typed with the storage as `ValueStorage | null`.

  **Migration:** regenerate `__metadata.json` (or refetch a cached index). A tabular row that carried `<X>_Base64Data` as a plain field carries `<X>` instead.

- [#354](https://github.com/hacker-cb/1c-odata/pull/354) [`2d6c2b7`](https://github.com/hacker-cb/1c-odata/commit/2d6c2b73d2351525a27aa4e209cb4c1a264c26fa) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A request timeout that is not a finite non-negative number is refused instead of silently meaning "no timeout" ([#352](https://github.com/hacker-cb/1c-odata/issues/352)). The transport starts its timer only for a positive number, so a `'30s'` or `'30000'` string, `null`, `NaN` or a negative value — from untyped code, a JSON or `.1c-odatarc` config (a non-numeric value arrives there as a string) — dropped the timeout altogether, and a request to a base that stopped answering hung for good. `null` in `fetchMetadataXml` / `fetchMetadataIndex`, and in a `fetchTimeout` handed to `runFetch` from code, was taken for the default instead. (In a config file a `null` the config layers drop as they merge — a top-level one, or one in a target another layer also declares — is still a key left unset, as before.)

  Now an `InvalidArgumentError` naming the field is thrown, before any request, for anything but `undefined` or a finite non-negative number:

  - `ODataV3Client` constructor — `ClientOptions.timeout` (`argument: 'opts.timeout'`); `createDynamicClient` checks its `client.timeout` before the `$metadata` download (`argument: 'client.timeout'`);
  - every call — `RequestOptions.timeout` (`argument: 'timeout'`), checked where the request is made, so every read, write, `.raw()`, `readStream`/`writeStream`, register helper and function call;
  - `fetchMetadataXml` / `fetchMetadataIndex` (so `createDynamicClient`) — `timeout` (`argument: 'timeout'`);
  - `1c-odata` `loadConfig` and `runFetch` — `fetchTimeout`, config-level and per target (`argument: 'fetchTimeout'`, the message naming the target); `runGenerate`, which checks each target as `runFetch` does (`checkTarget`), refuses a bad per-target one too.

  `0` still means no timeout. `Infinity` is refused too: it never meant "no timeout" — the timer capped it at `2³¹ − 1` ms (about 24.8 days) and a `TimeoutError` reported that — and `0` (or leaving the option out) is the one way to say none. A finite value above that limit is still capped at it, as before.

  A per-call `timeout` or `retry` given as `undefined` (untyped code passing `{ timeout: opts.timeout }` on) now keeps the client's value; it used to override it, running the call with no timeout and no retries. `retry: false` still turns retries off for the call.

  Migration: pass a number of milliseconds — `30_000`, not `'30s'`. For no timeout pass `0` (on the client, leaving `timeout` out does the same; `fetchMetadataXml` / `fetchMetadataIndex` and the CLI's `fetchTimeout` default to 120 000 ms when left out). `Infinity` was a cap of about 24.8 days: pass that many milliseconds (`2_147_483_647`) to keep it, or `0` for none. In a `.1c-odatarc` write the number bare (`fetchTimeout=30000`).

- [#327](https://github.com/hacker-cb/1c-odata/pull/327) [`904ccfb`](https://github.com/hacker-cb/1c-odata/commit/904ccfbebb3a2334583776dac18a2ca159a1d0e5) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A dimension an `$expand` brings into a register's virtual table row is read with its own schema ([#318](https://github.com/hacker-cb/1c-odata/issues/318)). A `<Reg>_Balance` / `_Turnover` / `_BalanceAndTurnover` / … row is a ComplexType, which 1С declares without navigation properties — a dimension there is only `<X>_Key` — yet `query('<Reg>/Balance()').expand('Номенклатура')` — `<Reg>/Balance()?$expand=Номенклатура` — sends the entity under `Номенклатура`, beside `Номенклатура_Key` (checked live, УТ 11.5). The index recorded no navigation for the row, so the parser read the expanded entity schema-less: an `Edm.Int64` stayed the wire string, `Edm.DateTime` went by the heuristic.

  `buildMetadataIndex` (so `fetchMetadataIndex`, `createDynamicClient` and codegen's `__metadata.json`) now gives each ComplexType a read function bound to a register's set returns (the `FunctionImport`'s `ReturnType`, as `MetadataIndex.functions` records it) the navigation `<X>` of the register's `<type>_RecordType` for each `<X>_Key` it has and no property `<X>` — `EntitySchema.navigation`, as on an EntityType, only where its target is in the index. A `_Key` whose record type declares no navigation of that name gets none, and that expanded dimension still reads schema-less (an accounting register's dimensions split by side are the next note's, [#330](https://github.com/hacker-cb/1c-odata/issues/330)); a row type two registers return with different navigations gets none either. Measured: 1012 navigations on УТ 11.5 (+123 KB, ≈1 % of `__metadata.json`), 412 on БП 3.0 (+48 KB, ≈0.4 %); the rest of the file is unchanged.

  **Migration:** regenerate `__metadata.json` (`1c-odata generate`) or refetch a cached index to get it — an older index still loads and reads such an expanded dimension schema-less, as before. With a new one, an expanded dimension's `Edm.Int64` is converted per `int64Mode` (a `number`, or a `bigint`; `'string'` keeps it the wire string) and its `Edm.DateTime` per `dateMode`.

- [#311](https://github.com/hacker-cb/1c-odata/pull/311) [`9da657e`](https://github.com/hacker-cb/1c-odata/commit/9da657e2e16e8d719ff6f93a0dd28245145edb04) Thanks [@hacker-cb](https://github.com/hacker-cb)! - The rows of a register's virtual table are read with their schema. `query('InformationRegister_X/SliceLast()')`, `client.register(set).sliceLast()` / `balance()` / `turnovers()` / …, and `client.functions.<Set>.<Function>()` read their rows with the type 1С declares them to have — `Edm.Int64` converted per `int64Mode`, `Edm.DateTime` by the schema rather than the heuristic, a ValueStorage grouped (selected by its halves and read in `minimalmetadata`, as on entity sets), an entity an `$expand` brings with its own schema (an `$expand` goes through `query()`; on a register's `_Balance` / `_Turnover` / … row, a dimension whose navigation the register's record type declares — [#318](https://github.com/hacker-cb/1c-odata/issues/318)), and `filter()` typed by the row's fields. Before, every such path was read schema-less: a `Кратность` of `InformationRegister_КурсыВалют/SliceLast()` came back as the string `"1"`, against the `number` codegen types it as.

  `buildMetadataIndex` (and so `fetchMetadataIndex`, `createDynamicClient` and the codegen-emitted `__metadata.json`) records the row type of every read function bound to an entity set in a new optional `MetadataIndex.functions` — `{ [set]: { [function]: { type } } }`, from each `FunctionImport`'s `ReturnType="Collection(<ns>.T)"`: the set's own type for `SliceLast` / `SliceFirst`, `<type>_Balance`, `_Turnover`, … for the others (about +3 % to `__metadata.json` on УТ 11.5 / БП 3.0). The key goes last; the rest of the file is unchanged. `parseMetadataIndex` checks its shape; a type it names that the index lacks reads schema-less. **An index without it — a `__metadata.json` generated, or a cache stored, before this release — reads virtual tables schema-less as before until it is regenerated (`1c-odata generate`) or fetched again.**

### Patch Changes

- [#324](https://github.com/hacker-cb/1c-odata/pull/324) [`c350a63`](https://github.com/hacker-cb/1c-odata/commit/c350a6330728fa54a73f221b844786e191f5ce70) Thanks [@hacker-cb](https://github.com/hacker-cb)! - With `include`, the types named by the properties of a ComplexType a kept set's function returns are kept too ([#317](https://github.com/hacker-cb/1c-odata/issues/317)). The dependency closure (`buildMetadataIndex({ filter })`, `fetchMetadataIndex` / `createDynamicClient` with a `filter`, `1c-odata generate` with `include`) added a function's return type only after its walk over ComplexType properties had ended, so a type reached only through such a return type was dropped: with `include: ['AccountingRegister_Хозрасчетный']` on БП 3.0, `…_ExtDimensions` and `…_RecordsWithExtDimensions` were kept but `PointInTime`, the type of their `PointInTime` property, was not — the generated `complex-types.ts` referenced a type it never emitted and failed to compile, and the index held no schema for it, so `PointInTime.Date` was read by the date heuristic. The return types are now walked inside the closure's fixed point. Without `include` the generated types and the index are unchanged; only the `closure` debug section of `__metadata.json` (and the list `1c-odata generate` prints) now names such a type among the additions, with the property that pulled it.

- [#340](https://github.com/hacker-cb/1c-odata/pull/340) [`4531697`](https://github.com/hacker-cb/1c-odata/commit/4531697f698ce22964df6da88faa8bcaebcb024b) Thanks [@hacker-cb](https://github.com/hacker-cb)! - `fetchMetadataIndex` and `createDynamicClient` check the connection before the `$metadata` download ([#333](https://github.com/hacker-cb/1c-odata/issues/333)). They checked only the service root: a wrong or missing `serverTimezone` was refused by the `ODataV3Client` constructor after a 10+ MB download (up to `1 + maxRetries` attempts), and a connection without `auth` — or a `null` one from untyped code — failed with a raw `TypeError`.

  Now both throw an `InvalidArgumentError` before any request, with the rules of `validateConnection` but one — a user of 1С with an empty password is still taken:

  - a connection that is not an object — `Connection must be an object`;
  - `baseUrl` — the service-root rules as before, and no credentials in it (`argument: 'baseUrl'`);
  - `auth` missing (`argument: 'auth'`), `auth.username` not a non-empty string (`'auth.username'`), `auth.password` not a string (`'auth.password'`);
  - in `createDynamicClient` only, `serverTimezone` missing or not an IANA time zone (`argument: 'serverTimezone'`) — the client it returns needs it. `fetchMetadataIndex` does not use the time zone and does not check it: a call without one, to cache the index, works as before.

  Also: `fetchMetadataXml` refuses credentials inside `baseUrl` (`argument: 'baseUrl'`), as the README says — Node's `fetch` refused such a URL itself, and the `NetworkError` carried it whole in `request.url`.

  Migration: a connection with credentials inside `baseUrl` never downloaded — `fetch` refuses such a URL; split them off with `parseConnectionUrl`. Code that passed an empty `username` (typed or not) now gets the `InvalidArgumentError` before the download: name the 1С user.

- [#281](https://github.com/hacker-cb/1c-odata/pull/281) [`5749192`](https://github.com/hacker-cb/1c-odata/commit/574919252281f4250df34e8f3711fd7f729250c7) Thanks [@hacker-cb](https://github.com/hacker-cb)! - A key named `__proto__` — in a response body, a write payload or an EDMX — is an own field of the object it belongs to, never its prototype ([#275](https://github.com/hacker-cb/1c-odata/issues/275)).

  The parser copied each field of a row into `{}` by assignment, so a body like `{"value":[{"__proto__":{"x":1},"a":2}]}` gave a row with the keys `['a']` whose `row.x` was `1`; nested objects and tabular rows did the same, and so did the write transform on a payload carrying such a field. `buildMetadataIndex` wrote type, property and entity-set names the same way, so an EDMX type named `__proto__` replaced the prototype of `schemas` and left `entitySetToType` naming a type `parseMetadataIndex` then refused, failing the whole index.

  Such a key is now defined as an ordinary own field. Rows, payloads, `schemas`, `entitySetToType` and each type's `properties` keep their plain `Object` prototype — `row.hasOwnProperty` works as before — and the field serializes back as it came (`enums` stays the null-prototype dictionary it was). Nothing changes for 1С, which sends no such names: `__metadata.json` of a real base is byte-for-byte the same.

  `validateOnWrite` (`validateEntity`) counts a property whose name `Object.prototype` carries (`__proto__`, `constructor`, …) only as the payload's own field: a non-nullable one the payload lacked read `Object.prototype` / `Object` and passed its `required` check. Every other name reads as before.

  `buildMetadataIndex` lists in `entitySetToType` only the sets whose type `schemas` holds. An EntitySet whose type lies in another namespace or is missing from the EDMX was listed under a type no schema stands for, and `parseMetadataIndex` refuses such an index whole — a `__metadata.json` codegen emitted for that EDMX would not load. Such a set reads and writes schema-less either way; 1С's EDMX has none, so the index of a real base does not change.

- Updated dependencies [[`fcdde12`](https://github.com/hacker-cb/1c-odata/commit/fcdde12fc50dccaeffc7a41a4ef88e98ba27f0eb), [`0a18b11`](https://github.com/hacker-cb/1c-odata/commit/0a18b11d5f89946fdda2a384391a919d79d84b5e), [`e0c77df`](https://github.com/hacker-cb/1c-odata/commit/e0c77dff8c58f8ff0fd59e3a6b1be430d4922298), [`7e7129d`](https://github.com/hacker-cb/1c-odata/commit/7e7129dde5374ec09c9c2c8fba490d6157507269), [`3c9a9ed`](https://github.com/hacker-cb/1c-odata/commit/3c9a9edc41e16ff8dbd5c80aa0922a5f607c9d79), [`d955f6b`](https://github.com/hacker-cb/1c-odata/commit/d955f6b135564185a62e7eef8434dc77b1c248b0), [`6818921`](https://github.com/hacker-cb/1c-odata/commit/6818921ad2784f919841b6625822015309a4019b), [`6818921`](https://github.com/hacker-cb/1c-odata/commit/6818921ad2784f919841b6625822015309a4019b), [`60c8278`](https://github.com/hacker-cb/1c-odata/commit/60c82789df54ae352e6c58c4da9a772a52ee0270), [`cbb1d50`](https://github.com/hacker-cb/1c-odata/commit/cbb1d507ae2f1fe3c1e8c1a4b27c0b75b1871df8), [`97c8a86`](https://github.com/hacker-cb/1c-odata/commit/97c8a86acec9c41c3b39457e191be3d041611be7), [`cbb1d50`](https://github.com/hacker-cb/1c-odata/commit/cbb1d507ae2f1fe3c1e8c1a4b27c0b75b1871df8), [`5749192`](https://github.com/hacker-cb/1c-odata/commit/574919252281f4250df34e8f3711fd7f729250c7), [`2ba7a2b`](https://github.com/hacker-cb/1c-odata/commit/2ba7a2b165ddd8bd834b0fbad5751eb56a592c8a), [`829bfc5`](https://github.com/hacker-cb/1c-odata/commit/829bfc5f5dcb6596a7ba81a1d15d126ff3e8277e), [`6a712da`](https://github.com/hacker-cb/1c-odata/commit/6a712dacd43fcb80596a3bd1d7db5563905f3ad8), [`7e7129d`](https://github.com/hacker-cb/1c-odata/commit/7e7129dde5374ec09c9c2c8fba490d6157507269), [`f433f82`](https://github.com/hacker-cb/1c-odata/commit/f433f820d62bf16f5af7f3d43ded47e8ed21148f), [`2d6c2b7`](https://github.com/hacker-cb/1c-odata/commit/2d6c2b73d2351525a27aa4e209cb4c1a264c26fa), [`4958e91`](https://github.com/hacker-cb/1c-odata/commit/4958e91830f766b398ef66befac0ca08f063d1e9), [`4958e91`](https://github.com/hacker-cb/1c-odata/commit/4958e91830f766b398ef66befac0ca08f063d1e9), [`60c8278`](https://github.com/hacker-cb/1c-odata/commit/60c82789df54ae352e6c58c4da9a772a52ee0270), [`4f500c9`](https://github.com/hacker-cb/1c-odata/commit/4f500c90f226f96d103f0daf032b131fa4047e06), [`db7024b`](https://github.com/hacker-cb/1c-odata/commit/db7024b5919fa1d4aedfdf07d7d7a0a86a6f8c97), [`9da657e`](https://github.com/hacker-cb/1c-odata/commit/9da657e2e16e8d719ff6f93a0dd28245145edb04), [`3c9a9ed`](https://github.com/hacker-cb/1c-odata/commit/3c9a9edc41e16ff8dbd5c80aa0922a5f607c9d79)]:
  - @1c-odata/client@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies [[`b941e19`](https://github.com/hacker-cb/1c-odata/commit/b941e19ad30478fa98642a609b5d20692e6dc175), [`b80c9e8`](https://github.com/hacker-cb/1c-odata/commit/b80c9e85a963feca8bbd7d26c8580b10efbb59cd), [`b80c9e8`](https://github.com/hacker-cb/1c-odata/commit/b80c9e85a963feca8bbd7d26c8580b10efbb59cd), [`b941e19`](https://github.com/hacker-cb/1c-odata/commit/b941e19ad30478fa98642a609b5d20692e6dc175)]:
  - @1c-odata/client@0.12.0

## 0.11.1

### Patch Changes

- Updated dependencies [[`687d1b4`](https://github.com/hacker-cb/1c-odata/commit/687d1b46b1a6e576ab0d6c8a81c57768cd4b833c)]:
  - @1c-odata/client@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [[`46a34c1`](https://github.com/hacker-cb/1c-odata/commit/46a34c1a9235262a03ddf957950cab88fa6732ae), [`f3d172d`](https://github.com/hacker-cb/1c-odata/commit/f3d172d131178aa0515f53eb943debe43ee14b71), [`aa0b7c9`](https://github.com/hacker-cb/1c-odata/commit/aa0b7c94ec502e24dd20c2d513385cd953c2fdae), [`815c221`](https://github.com/hacker-cb/1c-odata/commit/815c221cbf3e596039bb5c7a595c365bc8656a8d), [`e629dcc`](https://github.com/hacker-cb/1c-odata/commit/e629dccc502d43baf73d40ddaa2cb67726f9b24f), [`f79571c`](https://github.com/hacker-cb/1c-odata/commit/f79571c6aca37e8bc3f03c3d71545c9f87dadd61), [`f3d172d`](https://github.com/hacker-cb/1c-odata/commit/f3d172d131178aa0515f53eb943debe43ee14b71), [`f3d172d`](https://github.com/hacker-cb/1c-odata/commit/f3d172d131178aa0515f53eb943debe43ee14b71)]:
  - @1c-odata/client@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [[`7107749`](https://github.com/hacker-cb/1c-odata/commit/71077490251dd188f72fde6e28be5be50a69d6dc), [`e57da5a`](https://github.com/hacker-cb/1c-odata/commit/e57da5ac51a9bfde50071c58ae5e83cee789c1ae), [`7f48030`](https://github.com/hacker-cb/1c-odata/commit/7f48030e7156536b2f05afe469f721d866a4c7cf), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b09961c`](https://github.com/hacker-cb/1c-odata/commit/b09961cb9fa556462bc95b2163bbdda00f297fb5), [`fdbd37c`](https://github.com/hacker-cb/1c-odata/commit/fdbd37c0ba36a9857a509dc2c89d989cb9eeda9b)]:
  - @1c-odata/client@0.10.0

## 0.9.1

### Patch Changes

- Updated dependencies [[`5b7df24`](https://github.com/hacker-cb/1c-odata/commit/5b7df24d16b07d8c6775a589523c3ac09efdd67f), [`6c9aa0d`](https://github.com/hacker-cb/1c-odata/commit/6c9aa0dcb153d1ba3b6a308651d90c40685d688c), [`6dd16fe`](https://github.com/hacker-cb/1c-odata/commit/6dd16fe27544cd8fcf7d612a2773331a974d74dd), [`8d973aa`](https://github.com/hacker-cb/1c-odata/commit/8d973aa5cf636d8d214bb1fbb99f9fe1e62d08d2)]:
  - @1c-odata/client@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies [[`496ab3d`](https://github.com/hacker-cb/1c-odata/commit/496ab3d631da878443a418b22958875889e0a23c), [`81ee92b`](https://github.com/hacker-cb/1c-odata/commit/81ee92b7885c2082b467558773743ecc7c9e49f0), [`29996ce`](https://github.com/hacker-cb/1c-odata/commit/29996ce439d8651d36480d5791a0bbb65b3fd97e), [`1f23acd`](https://github.com/hacker-cb/1c-odata/commit/1f23acd3d1f12965fb6e70fa0b9c54f0c5e8c7b7), [`28ddb8a`](https://github.com/hacker-cb/1c-odata/commit/28ddb8ae0d03ed02784b654645c544225e9660dd), [`59ace8d`](https://github.com/hacker-cb/1c-odata/commit/59ace8d4599602d21b65f416239f515a2c57f610), [`bc82f74`](https://github.com/hacker-cb/1c-odata/commit/bc82f740a603a3df4f20be876ab86d3a135c73fe)]:
  - @1c-odata/client@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies [[`7432911`](https://github.com/hacker-cb/1c-odata/commit/7432911062c53652241da8f86d45b0358c6c7e56), [`d717164`](https://github.com/hacker-cb/1c-odata/commit/d7171641b4eaa907d3b859b61ff9f554e2559aa4), [`a2334fd`](https://github.com/hacker-cb/1c-odata/commit/a2334fd33035bd6f55b6ae5c8d477b9b116982c2)]:
  - @1c-odata/client@0.8.0

## 0.7.0

### Minor Changes

- [#126](https://github.com/hacker-cb/1c-odata/pull/126) [`3146289`](https://github.com/hacker-cb/1c-odata/commit/3146289e4304b1ea5bf531be6a8496456c6cf228) Thanks [@hacker-cb](https://github.com/hacker-cb)! - **Breaking:** the minimum supported Node version is now 24.18.0 (was 22.21.0).

  Node 22 "Jod" has left active LTS and is in maintenance; Node 24 "Krypton" is
  the active LTS line and is supported until 2028-04-30. Installing on Node 22
  will now be refused or warned about by npm/pnpm, depending on your client.

  No source change accompanies this. The library does not yet use any API that
  Node 22 lacks — the floor moves so that the version CI exercises and the version
  the packages advertise are one and the same. Keeping the advertised floor below the tested one meant the
  promise was never actually verified, which is the defect this closes.

  `@types/node` is pinned to the matching major for the same reason: types
  describing a runtime above the floor let an API that does not exist there
  typecheck green and fail at runtime for anyone who installed at the advertised
  minimum.

  If you are pinned to Node 22, stay on the previous release until you can move —
  v0.x carries no compatibility shims (see STABILITY.md).

### Patch Changes

- Updated dependencies [[`3146289`](https://github.com/hacker-cb/1c-odata/commit/3146289e4304b1ea5bf531be6a8496456c6cf228)]:
  - @1c-odata/client@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies []:
  - @1c-odata/client@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [[`bc33cc0`](https://github.com/hacker-cb/1c-odata/commit/bc33cc0733238ee241d3106b9854c78bf02fb62b)]:
  - @1c-odata/client@0.5.0

## 0.4.1

### Patch Changes

- [#39](https://github.com/hacker-cb/1c-odata/pull/39) [`b187b01`](https://github.com/hacker-cb/1c-odata/commit/b187b014074601526a49928c74a3064feede3b12) Thanks [@hacker-cb](https://github.com/hacker-cb)! - fix(release): publish via `pnpm pack` so `workspace:*` deps are rewritten to concrete versions

  The release workflow published with `npm publish`, which does not rewrite the
  `workspace:` protocol. As a result `@1c-odata/metadata` and `@1c-odata/cli` (and
  transitively `@1c-odata/mcp`) shipped with `"@1c-odata/client": "workspace:*"` in
  their published manifests and were uninstallable from npm (`EUNSUPPORTEDPROTOCOL`).
  The workflow now publishes a `pnpm pack` tarball, which rewrites workspace deps to
  the released version, so a plain `npm install` / `npx` resolves them. (`@1c-odata/client`
  is dependency-free and was unaffected; it bumps with the fixed group.)

- Updated dependencies [[`b187b01`](https://github.com/hacker-cb/1c-odata/commit/b187b014074601526a49928c74a3064feede3b12)]:
  - @1c-odata/client@0.4.1

## 0.4.0

### Minor Changes

- [#29](https://github.com/hacker-cb/1c-odata/pull/29) [`27c207a`](https://github.com/hacker-cb/1c-odata/commit/27c207a770b6969872db5f07b7a334574313a12a) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Error-handling architecture: honest `HTTPError` envelope model, request context on every error, and a dedicated `MetadataError`.

  - `ODataError` now carries `request?: { method, url }`, populated on every request-originated error (`HTTPError`, `NetworkError`, `TimeoutError`) so a caught error knows which call produced it. It excludes headers by design — the `Authorization` header never lands in logs. Errors not tied to a request (`InvalidArgumentError`, `ValidationError`, `MetadataError`) omit it.
  - `HTTPError` no longer fabricates an OData body when the server didn't send one. `ErrorFormat` gains `'none'`; the parsed-envelope field is renamed `body` → `odata` and is now optional, as is `code` (both present only with a real JSON/XML `odata.error`); a new `rawBody` carries a truncated (≤512 char) snippet of the raw response. A non-2xx with no recognizable envelope (wrong entity-set path, missing base, over-long URL, HTML/proxy error page) now throws a real `HTTPError` with the status preserved and an actionable message — previously this surfaced as a `ParseError` that dropped the status code.
  - New `MetadataError` (extends `ODataError`) for schema-metadata failures: `loadMetadataIndex` / `parseMetadataIndex` and `parseEdmx` now throw it instead of `ParseError`. `ParseError` is reserved for HTTP response-body parse failures. `@1c-odata/metadata` re-exports `MetadataError` and `ODataError` so consumers can catch without a separate `@1c-odata/client` import.
  - `ConcurrencyError` from the client-side `expectVersion` guard no longer fabricates `errorFormat:'json'`/`body`/`code` — it reports `errorFormat:'none'` (no server response exists) while keeping `status: 412` and subclass identity.

  **Breaking (v0.x):**

  - `HTTPError.body` is renamed to `HTTPError.odata` and is now `ODataErrorBody | undefined`; `HTTPError.code` is now `string | undefined`. Guard before dereferencing (e.g. `err.odata?.message`).
  - A 401/412 _without_ an OData envelope now arrives as a generic `HTTPError` (with `status === 401`/`412`), not `PermissionError`/`ConcurrencyError`.
  - `loadMetadataIndex` / `parseMetadataIndex` / `parseEdmx` now throw `MetadataError` instead of `ParseError`. Catch `MetadataError` for local metadata/EDMX failures, or `ODataError` to cover both domains.

  `instanceof` identity, `HTTPError.status` (always present), and `Error.message` mutability are unchanged.

- [#19](https://github.com/hacker-cb/1c-odata/pull/19) [`968a14e`](https://github.com/hacker-cb/1c-odata/commit/968a14e3c52e70026a1c4eae5336d63c0ca386b3) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Split the runtime connection descriptor from the build-time codegen config.

  The single `defineConfig` / `CliConfig` object mixed three lifecycles in one file the app runtime had to import: the runtime connection (`baseUrl`/`auth`/`serverTimezone`/`shape`), build-only codegen settings (`include`, `fetchTimeout`, `metadataDir`, `generatedDir`), and secrets. They are now cleanly separated:

  - **`@1c-odata/client`** owns the runtime `Connection` — now just `baseUrl`, `auth`, `serverTimezone`, `shape` — plus a new `defineConnection` helper. `CliConfig` and `defineConfig` are **removed** from this package (the zero-dep runtime core no longer carries build-tool concepts).
  - **`@1c-odata/cli`** owns the build-time codegen config: new `defineCodegenConfig` + `CodegenConfig` / `CodegenTarget` types. A target wraps a `connection` plus codegen options.
  - The app runtime no longer imports `1c-odata.config.ts` — it builds its `Connection` directly (from env, a database, a vault, …), so build settings and secrets stay out of the runtime graph.

  **Migration — `1c-odata.config.ts`:**

  ```diff
  -import { defineConfig, parseConnectionUrl } from '@1c-odata/client'
  +import { parseConnectionUrl } from '@1c-odata/client'
  +import { defineCodegenConfig } from '@1c-odata/cli'

  -export default defineConfig({
  -  connections: {
  -    trade: {
  -      ...parseConnectionUrl(url),
  -      serverTimezone: 'Europe/Moscow',
  -      codegen: { include: ['Catalog_*'] },
  -    },
  -  },
  -})
  +export default defineCodegenConfig({
  +  targets: {
  +    trade: {
  +      connection: { ...parseConnectionUrl(url), serverTimezone: 'Europe/Moscow' },
  +      include: ['Catalog_*'],
  +    },
  +  },
  +})
  ```

  **Migration — runtime** (build the `Connection`, don't import the config file):

  ```diff
  -import config from '../1c-odata.config.js'
  -const client = new ODataV3Client(clientOptionsFromConnection(config.connections.trade!))
  +import { defineConnection, parseConnectionUrl } from '@1c-odata/client'
  +const conn = defineConnection({ ...parseConnectionUrl(process.env.ONEC_URL!), serverTimezone: 'Europe/Moscow' })
  +const client = new ODataV3Client(clientOptionsFromConnection(conn))
  ```

  Other breaking changes:

  - CLI selection flag renamed `--connection` → `--target` (e.g. `1c-odata fetch --target trade`).
  - `Connection.fetchTimeout` removed — set the `$metadata` download timeout per codegen target (`CodegenTarget.fetchTimeout`), at config level (`CodegenConfig.fetchTimeout`), or per call (`fetchMetadataIndex(conn, { timeout })`).
  - `Connection.codegen` removed — the `include` whitelist now lives directly on the codegen target.

### Patch Changes

- [#36](https://github.com/hacker-cb/1c-odata/pull/36) [`c48e6dc`](https://github.com/hacker-cb/1c-odata/commit/c48e6dcb661ddbd30a715f9292c36723fa900197) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Fail loudly with actionable errors on the dynamic / live-metadata path:

  - **`fetchMetadataXml` rejects non-EDMX responses.** The most common dynamic-mode failure — a wrong base URL, or an unauthenticated request redirected to an HTML login/portal page returning `200` — previously flowed into `parseEdmx` and surfaced as a cryptic `Expected <edmx:Edmx> root element`. It now throws a `MetadataError` naming the URL, status, content-type, and the first bytes of the body.
  - **`MetadataError` from `fetchMetadataIndex` carries request context.** A parse failure on a live `$metadata` now attaches the source URL (`error.request`), so a multi-target / multi-tenant setup can tell which base produced the bad XML.
  - **`ODataV3Client` validates IANA timezone validity in its constructor**, not just presence. A client built directly via `new ODataV3Client({...})` (bypassing `validateConnection`) with a bogus `serverTimezone` now throws `InvalidArgumentError` immediately instead of silently shifting every parsed/written `DateTime`.

- Updated dependencies [[`70cef5e`](https://github.com/hacker-cb/1c-odata/commit/70cef5e9066422c15871874b47f79cb06efdc777), [`8a09e92`](https://github.com/hacker-cb/1c-odata/commit/8a09e92b7422e4e855b1b3e9bf726f61bcd53d9b), [`27c207a`](https://github.com/hacker-cb/1c-odata/commit/27c207a770b6969872db5f07b7a334574313a12a), [`4415ac4`](https://github.com/hacker-cb/1c-odata/commit/4415ac4dae057a5c5131aad18ddedc0a7ba738de), [`c48e6dc`](https://github.com/hacker-cb/1c-odata/commit/c48e6dcb661ddbd30a715f9292c36723fa900197), [`f065038`](https://github.com/hacker-cb/1c-odata/commit/f0650388106795f5754d2f77574cfee8d45f50f9), [`968a14e`](https://github.com/hacker-cb/1c-odata/commit/968a14e3c52e70026a1c4eae5336d63c0ca386b3), [`b1507e8`](https://github.com/hacker-cb/1c-odata/commit/b1507e8c98bba793527cfdb8a07059b06628f983)]:
  - @1c-odata/client@0.4.0

## 0.3.0

### Minor Changes

- [#7](https://github.com/hacker-cb/1c-odata/pull/7) [`2867f7d`](https://github.com/hacker-cb/1c-odata/commit/2867f7d987c18d26bc1b43cadc4cf16c40c7edce) Thanks [@hacker-cb](https://github.com/hacker-cb)! - New package: 1С OData V3 schema toolkit. Parse `$metadata` (EDMX XML) with `parseEdmx`, build a runtime `MetadataIndex` with `buildMetadataIndex(model, { shape, filter })` — the same structure codegen emits as `__metadata.json`, now available at runtime without generating TypeScript files. Also exposes the schema-analysis helpers previously internal to codegen: entity-kind classification (`classifyEntity`, `KIND_ORDER`, `KIND_TO_FOLDER`, `tailName`), dependency closure (`computeClosure`), tabular-part linking (`linkTabularParts`), ValueStorage detection (`detectValueStorage`), and function-import grouping (`groupFunctionImportsByEntitySet`).

- [#9](https://github.com/hacker-cb/1c-odata/pull/9) [`39e3003`](https://github.com/hacker-cb/1c-odata/commit/39e3003a1f287d0cf21ed519699379cc04774c1e) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Runtime mode: connect to any 1С base with zero generated files. New `fetchMetadataXml(opts)` (download `$metadata` with typed transport errors), `fetchMetadataIndex(conn, opts?)` (download → parse → `buildMetadataIndex` in one step, honoring `conn.shape` and an optional entity filter), and `createDynamicClient(conn, opts?)` (the above plus a ready `ODataV3Client` — full date / Int64 / ValueStorage handling and optional `validateOnWrite`). The index is plain JSON — cache it with `JSON.stringify` and revive via `parseMetadataIndex` from `@1c-odata/client`.

### Patch Changes

- Updated dependencies [[`0fff3c8`](https://github.com/hacker-cb/1c-odata/commit/0fff3c877f31526af8301646f3aa9663f5907f7c), [`39e3003`](https://github.com/hacker-cb/1c-odata/commit/39e3003a1f287d0cf21ed519699379cc04774c1e), [`39e3003`](https://github.com/hacker-cb/1c-odata/commit/39e3003a1f287d0cf21ed519699379cc04774c1e)]:
  - @1c-odata/client@0.3.0
