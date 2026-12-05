# Stability Policy

What is and isn't covered by semver across the `@1c-odata/*` monorepo.

## Public API surface

Public surface = every symbol reachable via a package's `package.json#exports` entrypoints (including subpaths like `@1c-odata/client/filter`), minus symbols tagged `@internal` in JSDoc. This covers the library package, `@1c-odata/client`. The application package — `@1c-odata/mcp` (local CLI + stdio MCP server) — has an operational contract instead; see [`@1c-odata/mcp` surface](#1c-odatamcp-surface-cli--mcp-server) below.

Semver-applicable:

- Exports from each `package.json#exports` entrypoint and their exact signatures
- Public fields and methods on exported classes
- Option shapes: `ClientOptions`, `Connection`, `DataShape`, `RequestOptions`, `MutationOptions`, `RetryPolicy`, `RequestHooks`
- Top-level helpers: `parseConnectionUrl`, `validateConnection`, `clientOptionsFromConnection`, `defineConnection` (`@1c-odata/client`)
- The schema API: `createClient`, `SchemaSource` (its options, `ttl`, `SchemaStore`, `Schema`, `SchemaFingerprint`, `SchemaEvent`), `defaultSchemaSource`, `buildMetadataIndex(xml)`, `DEFAULT_METADATA_RETRY_POLICY`, `ODataV3Client.schema`, `RequestHooks.schemaRefreshed` and its `SchemaRefreshedEvent`, `UnknownSchemaNameError`. A fingerprint compares only within one index format version: a release that builds the index differently changes it, and says so in its release note

NOT covered:

- `@1c-odata/client/internal` — namespaced escape hatch for `@1c-odata/mcp` (the EDMX parser and its model types, the `$metadata` download, the classifier, `schemaKey`) and integration tests; MAY break in minor releases. Safe because all `@1c-odata/*` packages are in one changesets `fixed` group and always release in lock-step — published versions cannot drift against each other.
- Files under `src/internal.ts` or `src/internal/**`
- Identifiers tagged `@internal` (stripped from emitted `.d.ts` via `stripInternal`)
- Deep imports bypassing `exports` (e.g. `@1c-odata/client/dist/<file>.js`)
- Wire format details (server behavior derives from the 1С platform)

## Versioning

- **v0.x (current)** — API is unstable. Minor versions MAY contain breaking changes. Every break is documented in [GitHub Releases](https://github.com/hacker-cb/1c-odata/releases) with a migration example. Patch versions are NEVER breaking.
- **v1.0+ (future)** — strict semver.

Workspace deps use `workspace:*`. All `@1c-odata/*` packages are one changesets `fixed` group, so they always release together at the same version. In v0.x a breaking change therefore ships as a **minor** bump across all of them at once (a major bump is reserved for v1.0) — never as a major in 0.x.

## Error contract

`ODataError` and its subclasses (`HTTPError`, `BusinessError`, `ConcurrencyError`, `PermissionError`, `NetworkError`, `TimeoutError`, `ParseError`, `MetadataError`, `ValidationError`, `InvalidArgumentError`) are part of the stable public API.

Guaranteed:

- `instanceof ODataError` succeeds for every error the library originates. Caller-supplied `AbortSignal` aborts are the one carve-out: the underlying `AbortError` is rethrown unchanged — deliberately, so consumer `signal.aborted` / `e.name === 'AbortError'` checks keep working (library-issued timeout aborts still surface as `TimeoutError`). An exception your own hook throws (`beforeRequest`, `afterResponse`, `onError`) is not the library's either: it reaches the caller as is — not wrapped, not passed to `onError`, never retried — where the call is still waiting for the hook; one thrown after the wait ended (`onError` on a timeout is not waited for at all — `RequestHooks` lists how long each hook is waited for) is dropped. (`onError` rethrowing the very error it was handed leaves that error the library's.) A caller's abort given its own reason — `controller.abort(reason)` — is rethrown as that reason, unchanged.
- Subclass identity is stable across minor versions.
- Constructor signature `(message, options)` with `options extends { cause?: unknown }`. ES2022 `cause` chain is always forwarded.
- `ODataError.request` (`{ method, url }`) is set on errors that originate from an HTTP request — `HTTPError` and its subclasses (`BusinessError` / `ConcurrencyError` / `PermissionError`), `NetworkError`, `TimeoutError` — and `undefined` otherwise (`InvalidArgumentError`, `ValidationError`, a `MetadataError` from validating an index, or a `ParseError` from parsing a successful response body). It deliberately excludes headers, so the `Authorization` header never reaches a log.
- The credentials a request sent never reach an error's text: `HTTPError.message`, `.rawBody`, `.statusText`, `.odata` and a `NetworkError`'s message have the `Authorization` value, the credentials after its scheme and, for `Basic`, the decoded `user:password` and the password (at least 4 characters) replaced by `[redacted]` wherever the server or a proxy echoed them — as written and in common JSON / HTML escaped spellings. An error's `cause` from the platform is forwarded unchanged (a JSON parser's error kept as the cause quotes nothing of a body that carried credentials). The client keeps the header in a private field, out of `util.inspect` / `JSON.stringify`; hooks still receive it in `RequestEvent.headers`.
- Structured fields on subclasses are stable. On `HTTPError`, `status` and `errorFormat` are always present; `code` and `odata` (the parsed 1С envelope) are present **only** when the server returned a recognizable `odata.error` (`errorFormat` `'json'`/`'xml'`) and are `undefined` for a non-OData response (`errorFormat: 'none'`), where `rawBody` instead holds a truncated snippet. Also stable: `TimeoutError.timeoutMs`, `ValidationError.issues`, `InvalidArgumentError.argument/received`.
- A non-2xx whose body is not a recognizable OData envelope (wrong entity-set path, over-long URL, HTML/proxy error page, a JSON body without `odata.error` or one that does not parse) surfaces as a generic `HTTPError` with the real `status` and `errorFormat: 'none'` — not a category subclass. A 401/412 *without* an envelope therefore arrives as `HTTPError` (with `status` 401/412), not `PermissionError`/`ConcurrencyError`.
- Schema-metadata failures — validating an index (`parseMetadataIndex`) or parsing an EDMX `$metadata` document (`parseEdmx`) — throw `MetadataError`, distinct from the HTTP response-body `ParseError`.

NOT covered: exact error message text — use class identity and structured fields for programmatic handling.

## Connection contract

`Connection` is part of the stable public API of `@1c-odata/client`.

Guaranteed:

- `Connection.serverTimezone` is required (`string`, no implicit default). Wrong timezone silently shifts DateTime parsing by hours; the library forces an explicit IANA choice — a zone name; a fixed UTC offset (`+03:00`) is refused, as it ignores daylight saving.
- `validateConnection(c: unknown): asserts c is Connection` throws `InvalidArgumentError` with structured `argument`/`received` fields. Use for tests and dynamic configs.
- `connectionAuth(conn): AuthOptions` — single source of truth for `BasicAuth` construction from a Connection; both `clientOptionsFromConnection` and the `$metadata` download route through it.

## The schema is required

There is no client without a schema: `ODataV3Client` takes a `metadataIndex` (`createClient` loads it from the base's `$metadata`), and without one its constructor throws `InvalidArgumentError` (`argument: 'opts.metadataIndex'`). No type is guessed from a value or a name anywhere — not a date-time from its look, not a GUID from a `*_Key` name. The following behaviors are contract, not implementation detail:

- **The path.** A read or a write whose entity set or virtual table (`<Set>/<Function>(…)`) the index does not hold is refused with `UnknownSchemaNameError` (`place` and `argument` `'entitySet'`; a path of no such shape, a plain `InvalidArgumentError`) before any request — one check every request makes. The index is the client's current one; the check never refreshes it.
- **Read:** every value is read by the type the schema declares for it, by the type contract below, ValueStorage pairs grouped — in the row and in every nested value: a tabular part's rows, a complex value, an expanded navigation, a composite reference's `<reference>_Expanded`, each by its own type's schema. Where that schema is not found, or the value's JSON form does not fit its declared type (an object in an `Edm.*` field, no array in a collection), the read is a `ParseError` naming the field's path and the type sought — a value is never handed over unread. A field the schema does not declare stays as the reply sent it, unconverted.
- **Write:** every field of the body, at any depth, must be one the schema declares: a navigation an `$expand` brought, a `<reference>_Expanded`, a protocol annotation (`odata.*`, `…@…`) or a name the base does not have is refused with `InvalidArgumentError` naming its path, before any request — none is dropped without a word. So is a value whose form does not fit its declared type, or that its type does not take (the type contract below). A number that is not finite (`NaN`, `±Infinity`) anywhere in the body is refused with `InvalidArgumentError` naming its path — JSON has no such number, and `JSON.stringify` would send it as `null`.
- **Filter and keys:** a value compared with a field, or keying a composite key, is written as the type the schema declares for that field takes it — by name or at the end of a path (`'Контрагент/Ref_Key'`): a GUID string `guid'…'` only for an `Edm.Guid` field, a date-time `datetime'…'`, a number bare, a string quoted; a value of another kind is an `InvalidArgumentError`.
- **The names of a request:** before any request, the entity set or virtual table it goes to, each name of its `$select` / `$orderby` / `$expand` and each field its filter DSL uses are checked against the client's current schema; one the schema does not hold is an `UnknownSchemaNameError` (an `InvalidArgumentError` whose `argument` is the `place` and `received` the path) carrying `entitySet`, `place`, `path`, `segment`, `owner`, `suggestions` and `schemaLoadedAt`, and nothing is sent. The schema is never refreshed for a request. A `raw()` filter expression and a virtual table's parameters (`Condition`, …) are not checked. Which similar names are suggested, and the message's wording, are not contract.
- **Which schema:** a client of `createClient` reads its `SchemaSource`'s snapshot at each call (`client.schema`) — a new snapshot reaches it from its next call on, and `hooks.schemaRefreshed` is called once per change and client, not waited for, its exceptions dropped; a call past the source's `ttl` starts the source's background load. A client given its index alone keeps it: its `schema.loadedAt` is when it was made, its `key` the service root and the `Basic` user name.

## The type contract

One rule per `Edm.*` type for read, write, filter and key (`edm.ts`):

- **`Edm.DateTime`** reads as a `OneCDateTime` — the base's clock `YYYY-MM-DDTHH:mm:ss`, no zone, whole seconds — carrying the client's `serverTimezone`; the empty date `0001-01-01T00:00:00` reads as `null`. Its `toJSON()` is the wire text, never shifted by a zone; `toDate()` the instant (a daylight-saving gap or overlap placed as `parseInZone`'s `'compatible'`); `equals` / `compare` read the clock alone; no `valueOf`. A wire text with a fraction of a second, an offset or no real date is a `ParseError`. A write or a literal takes a `OneCDateTime`, its wire text or a `Date` (its clock in `serverTimezone`); a written `Date` loses its milliseconds — 1С keeps whole seconds — while a literal keeps them (`….SSS`), so a filter bound is not moved; `null` writes the empty date.
- **`Edm.Int64`** reads as a `number` — a value past ±(2^53 − 1) is a `ParseError`, never a rounded number — or, per `int64Mode`, a `bigint` or exactly the wire text. **`Edm.Byte` / `SByte` / `Int16` / `Int32`** read as a `number` in the type's range. Writes take a safe-integer `number`, a `bigint` or a decimal integer string within the range; `Edm.Int64` goes as its decimal string, the others as JSON numbers. Whether a value may be written depends on the value alone, never on the client's read modes — another client may read what this one writes: a `bigint` past 2^53 and an exact decimal text are written under every `int64Mode` / `decimalMode`.
- **`Edm.Double` / `Single` / `Decimal`** read as a `number` whose decimal value equals the text the reply carried (`1.10`, `1E2` pass; `12345678901234567.89` is a `ParseError`), or — `decimalMode: 'string'` — exactly that text. The text is read through `JSON.parse`'s source access, on a page whose body holds a numeric token of 16 or more characters or with an exponent, or under `decimalMode: 'string'`; any other page parses as before, with no number able to lose precision. Writes take a finite `number` or a decimal string, sent as written (`JSON.rawJSON`, no digit lost); `Edm.Decimal` goes as its decimal text.
- **`Edm.Guid`** — a string in the 8-4-4-4-12 form; **`Edm.Boolean`** — a boolean; **`Edm.String`**, **`Edm.Binary`**, **`Edm.Stream`** and enumerations — strings. A value of another JSON type is a `ParseError` on read, an `InvalidArgumentError` on write.
- Any other `Edm.*` type (`Edm.DateTimeOffset`, `Edm.Time`, …) is a `ParseError` on read and an `InvalidArgumentError` on write.

`DataShape` is `{ int64Mode, decimalMode }`, `DEFAULT_SHAPE` `{ int64Mode: 'number', decimalMode: 'number' }`; a `shape` carrying the `dateMode` 0.14 removed is refused (`InvalidArgumentError`).

`shape` (`DataShape`) is a setting of the client — `ODataV3ClientOptions.shape`, `Connection.shape` — and no part of the index: one index serves clients with different shapes.

`MetadataIndex` is a structural contract — the source is not specified: an index a `SchemaSource` built from a live `$metadata`, one built from EDMX text (`buildMetadataIndex`), or a revived entry (`parseMetadataIndex`). `buildMetadataIndex` is the one code path that builds it, so every source behaves the same.

`parseMetadataIndex` refuses an index carrying `shape` (one 0.13 stored) — rebuild it — and one with a reference leading nowhere: a property typed `<ns>.T` / `Collection(<ns>.T)`, a navigation's target or a virtual table's row type the index holds no schema for (`MetadataError`); `buildMetadataIndex` never makes one — it leaves out a property of a type the EDMX does not declare (neither a type nor an enumeration), as it leaves out a navigation or a virtual table leading nowhere, and such a field is one outside the schema. An enumeration-typed property is a scalar, read and written as it is. A write goes to an entity set only — a virtual table is read-only; a reference is written as `<navigation>@odata.bind` (docs 17.4.13.1.3), which also satisfies its `<navigation>_Key` under `validateOnWrite`. A property's `maxLength` must be a non-negative integer. `INDEX_FORMAT_VERSION` is 2: a `SchemaStore` entry of an older version reads as a miss.

An entity an `$expand` brings is read with the schema of the navigation's target type — `EntitySchema.navigation`, recorded by `buildMetadataIndex` — exactly as the row itself is: `Edm.Int64` and `Edm.DateTime` converted and checked, ValueStorage grouped.

An entity an `$expand` brings through a reference of composite type (`$expand=Договор/Document_X/…`, docs 17.4.6.4) comes under `<reference>_Expanded`, a key the row keeps as 1С sends it; it is read with the schema of the type the row names in `<reference>_Type` — the only word on it: 1С expands the reference whatever type its value has, the type segment of the `$expand` steering only what is expanded inside. A row without `<reference>_Type`, with an empty one or one naming a type the index does not hold (`StandardODATA.Undefined` among them) beside an entity under `<reference>_Expanded` fails the read with `ParseError`; a `null` there is `null`. A base whose OData composition leaves out a type a composite reference may hold (`УстановитьСоставСтандартногоИнтерфейсаOData`) fails such a read if 1С expands a value of that type: the schema cannot describe it. So that the row carries it, a non-empty `$select` that leaves `<reference>_Type` out gets it added when the `$expand` goes through the reference, and such a read asks `minimalmetadata` (a type the EDMX does not list may bring a storage). A `$select` through the reference (`Договор/Document_X/Файл`) names a storage by its halves.

The rows of a register's virtual table — `query('<Set>/SliceLast()')`, `client.register(set)`, `client.functions.<Set>.<Function>()` — are read with the schema of the type 1С declares them to have (the `FunctionImport`'s `ReturnType`, recorded by `buildMetadataIndex` in `MetadataIndex.functions`): the set's own type for `SliceLast` / `SliceFirst`, `<type>_Balance`, `_Turnover`, … for the others. A dimension an `$expand` brings into such a row (`<Reg>/Balance()?$expand=Номенклатура`) is read with its own schema where the row's type records that navigation: a `<Reg>_Balance` / `_Turnover` / … is a ComplexType, which 1С gives no navigation properties, so `buildMetadataIndex` gives the row the navigation `<X>` of its register's `<type>_RecordType` for each `<X>_Key` the row has (and no property `<X>` of its own). An accounting register's record type declares a dimension split by side — `AccountDr` / `AccountCr`, `ВалютаDr` / `ВалютаCr` — never `Account`, while its row holds the one `Account_Key` and 1С expands `Account` there: the row gets `<X>` where the record type declares both `<X>Dr` and `<X>Cr` leading to the same target type and has no `<X>_Key` of its own (`Account`, `Валюта`, `Подразделение` of БП 3.0's `Хозрасчетный`). Nothing is derived from a name beyond those two forms. Where neither holds, the row's schema declares no such navigation — the entity 1С may expand under that name is a field outside the schema: a `_Turnover` row's `BalancedAccount`, `ВалютаBalanced`, `ПодразделениеBalanced` (no record type declares a pair of that name), the subconto tables' `Type` and `ExtDimensionTypeDr1`… (no record type declares a navigation to the subconto type), a pair whose sides lead to different types, or one side alone.

## `@1c-odata/mcp` surface (CLI + MCP server)

`@1c-odata/mcp` is an application, not a library — its meaningful contract is operational, versioned under the same [Versioning](#versioning) policy (a break ships as a minor bump in v0.x and is documented in the release).

Semver-applicable:

- The CLI command set and their primary flags: `add`, `list`, `remove`, `test`, `serve`; `--data-dir`, `--insecure-storage`, `--url`, `--login`, `--timezone` (required with `--url` for a new connection or a new base URL), `--password-stdin`, `--force`, `--no-verify`.
- The MCP tool names and their input shapes: `list_connections`, `list_entities`, `describe_entity`, `list_enums`, `query`, `get_entity`, `count`, `register_query`, `refresh_metadata`, `add_connection`, `remove_connection`.
- The on-disk contract: the `config.json` shape (`{ connections: { <name>: { baseUrl, login, serverTimezone, label?, shape?, addedBy?, passwordKey? } } }` — `addedBy: "agent"` marks a connection the MCP `add_connection` created, which never takes its password from `ONEC_<NAME>_PASSWORD` and stores it under `<name>@<16 hex of sha256(base URL)>`; `passwordKey: "target"` marks a person's connection storing it under `<name>+<the same hash>`, and a person's connection without it stores it under `<name>`; the base URL hashed is the target form — no userinfo, scheme and host lower-cased, default port and trailing `/` dropped), the `credentials.json` (0600) fallback format, the `.lock` file a change holds, the data-dir resolution order (`--data-dir` > `ONEC_MCP_DATA_DIR` > per-OS default), and the `ONEC_<NAME>_PASSWORD` env-var naming.

NOT covered:

- The OS-keychain entry naming (the `service` / `account` strings) is an implementation detail — it MAY change, and a change orphans previously stored keychain secrets (re-add them, or use `ONEC_<NAME>_PASSWORD`).
- Programmatic exports of `@1c-odata/mcp`. The `.` entrypoint (`createMcpServer`, `runServe`, plus the config / data-dir helpers) is a convenience for embedding the local stdio server and MAY change. The `@1c-odata/mcp/internal` subpath — the connection pool and its `ConnectionSource` seam, the read-only tool registrators, `SecretStore`, `passwordEnvVar`, and the response-limit helpers — is an explicit escape hatch for alternate hosts and tests/tooling, on the same footing as `@1c-odata/client/internal` (MAY break in a minor release; safe because the packages release in lock-step).
- Tool / CLI output text and error-message wording.

The per-data-dir keychain namespacing is a **behavioral break with no migration**: a secret stored under the previous flat `1c-odata` keychain service is not found after the upgrade — re-add the password (`1c-odata-mcp add <name>`) or set `ONEC_<NAME>_PASSWORD`. `config.json`, the `credentials.json` file backend, and env-var passwords are unaffected.
