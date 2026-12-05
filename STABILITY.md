# Stability Policy

What is and isn't covered by semver across the `@1c-odata/*` monorepo.

## Public API surface

Public surface = every symbol reachable via a package's `package.json#exports` entrypoints (including subpaths like `@1c-odata/client/filter`), minus symbols tagged `@internal` in JSDoc. This covers the library package, `@1c-odata/client`. The application package — `@1c-odata/mcp` (local CLI + stdio MCP server) — has an operational contract instead; see [`@1c-odata/mcp` surface](#1c-odatamcp-surface-cli--mcp-server) below.

Semver-applicable:

- Exports from each `package.json#exports` entrypoint and their exact signatures
- Public fields and methods on exported classes
- Option shapes: `ClientOptions`, `Connection`, `DataShape`, `RequestOptions`, `MutationOptions`, `RetryPolicy`, `RequestHooks`
- Top-level helpers: `parseConnectionUrl`, `validateConnection`, `clientOptionsFromConnection`, `defineConnection` (`@1c-odata/client`)
- The schema API: `createClient`, `SchemaSource` (its options, `SchemaStore`, `Schema`, `SchemaFingerprint`, `SchemaEvent`), `defaultSchemaSource`, `buildMetadataIndex(xml)`, `DEFAULT_METADATA_RETRY_POLICY`. A fingerprint compares only within one index format version: a release that builds the index differently changes it, and says so in its release note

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

## Schema-less (untyped) contract

`ODataV3Client` works without a `metadataIndex`; the following behaviors are contract, not implementation detail:

- **Read:** `Edm.DateTime` wire strings are recognized by a regex heuristic and parsed via `serverTimezone`; the `0001-01-01T00:00:00` sentinel maps to `null`. `Edm.Int64` stays a wire **string** (type information requires a schema). ValueStorage triples stay flat (`<X>_Base64Data` + `<X>_Type`).
- **Write:** `Date` instances convert to naive ISO in `serverTimezone` (value heuristic — applies with no index, and to entity sets / fields missing from a loaded index). `bigint` serializes as the `Edm.Int64` wire string. `null` is passed through as-is — no sentinel without a schema; pass `ONEC_EMPTY_DATE` explicitly to clear a date. A number that is not finite (`NaN`, `±Infinity`) anywhere in the body is refused with `InvalidArgumentError` naming its path, before any request of the write — JSON has no such number, and `JSON.stringify` would send it as `null`.
- `shape: { dateMode: 'string' }` disables date handling on **both** paths.
- `validateOnWrite: true` without a `metadataIndex` throws `InvalidArgumentError` at construction.

`MetadataIndex` is a structural contract — the source is not specified: an index a `SchemaSource` built from a live `$metadata`, one built from EDMX text (`buildMetadataIndex`), or a revived entry (`parseMetadataIndex`). `buildMetadataIndex` is the one code path that builds it, so every source behaves the same.

An entity an `$expand` brings is read with the schema of the navigation's target type — `EntitySchema.navigation`, recorded by `buildMetadataIndex` — exactly as the row itself is: `Edm.Int64` and `Edm.DateTime` converted and checked, ValueStorage grouped. An index without `navigation` — a cache of an index built before it was recorded — still loads and reads expanded entities schema-less (the contract above) until it is fetched again. A navigation whose target the index holds no schema for reads schema-less too, rather than failing the index.

An entity an `$expand` brings through a reference of composite type (`$expand=Договор/Document_X/…`, docs 17.4.6.4) comes under `<reference>_Expanded`, a key the row keeps as 1С sends it; it is read with the schema of the type the row names in `<reference>_Type` — the only word on it: 1С expands the reference whatever type its value has, the type segment of the `$expand` steering only what is expanded inside. A row without `<reference>_Type`, with an empty one or one naming a type the index does not hold reads it schema-less. So that the row carries it, a non-empty `$select` that leaves `<reference>_Type` out gets it added when the `$expand` goes through the reference, and such a read asks `minimalmetadata` (a type the EDMX does not list may bring a storage). A `$select` through the reference (`Договор/Document_X/Файл`) names a storage by its halves.

The rows of a register's virtual table — `query('<Set>/SliceLast()')`, `client.register(set)`, `client.functions.<Set>.<Function>()` — are read with the schema of the type 1С declares them to have (the `FunctionImport`'s `ReturnType`, recorded by `buildMetadataIndex` in `MetadataIndex.functions`): the set's own type for `SliceLast` / `SliceFirst`, `<type>_Balance`, `_Turnover`, … for the others. An index without `functions` — cached before it was recorded — reads them schema-less until it is fetched again; a row type the index holds no schema for reads schema-less too. A dimension an `$expand` brings into such a row (`<Reg>/Balance()?$expand=Номенклатура`) is read with its own schema where the row's type records that navigation: a `<Reg>_Balance` / `_Turnover` / … is a ComplexType, which 1С gives no navigation properties, so `buildMetadataIndex` gives the row the navigation `<X>` of its register's `<type>_RecordType` for each `<X>_Key` the row has (and no property `<X>` of its own). An accounting register's record type declares a dimension split by side — `AccountDr` / `AccountCr`, `ВалютаDr` / `ВалютаCr` — never `Account`, while its row holds the one `Account_Key` and 1С expands `Account` there: the row gets `<X>` where the record type declares both `<X>Dr` and `<X>Cr` leading to the same target type and has no `<X>_Key` of its own (`Account`, `Валюта`, `Подразделение` of БП 3.0's `Хозрасчетный`). Nothing is derived from a name beyond those two forms. Where neither holds the dimension reads schema-less, though 1С may expand it: a `_Turnover` row's `BalancedAccount`, `ВалютаBalanced`, `ПодразделениеBalanced` (no record type declares a pair of that name), the subconto tables' `Type` and `ExtDimensionTypeDr1`… (no record type declares a navigation to the subconto type), a pair whose sides lead to different types, or one side alone.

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
