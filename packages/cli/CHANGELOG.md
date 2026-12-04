# @1c-odata/cli

## 0.13.0

### Minor Changes

- [#339](https://github.com/hacker-cb/1c-odata/pull/339) [`bbe1bdb`](https://github.com/hacker-cb/1c-odata/commit/bbe1bdba7274b2e7490e967319fb215ec79ab306) Thanks [@hacker-cb](https://github.com/hacker-cb)! - An accounting register's dimension split by side is read with its own schema when an `$expand` brings it into a virtual table row ([#330](https://github.com/hacker-cb/1c-odata/issues/330)). The register's `<type>_RecordType` declares such a dimension only as a pair — `AccountDr` / `AccountCr`, `ВалютаDr` / `ВалютаCr`, `ПодразделениеDr` / `ПодразделениеCr` — while its `_Balance` / `_Turnover` / `_BalanceAndTurnover` row holds the one `Account_Key`, and `query('AccountingRegister_Хозрасчетный/Balance()').expand('Account')` sends the chart-of-accounts entity under `Account` (checked live, БП 3.0; `$expand=AccountDr` is refused there with 400). The row got no navigation for it, so the expanded account, currency or department read schema-less: an `Edm.Int64` stayed the wire string, `Edm.DateTime` went by the heuristic.

  `buildMetadataIndex` (so `fetchMetadataIndex`, `createDynamicClient` and codegen's `__metadata.json`) now gives such a row the navigation `<X>` for its `<X>_Key` where the record type declares both `<X>Dr` and `<X>Cr`, they lead to the same target type, and it has no `<X>_Key` of its own (the pair never stands in for an `<X>` the record type declares). The name is the row's own `<X>_Key`, the pair a declaration; nothing else is derived from a name. A pair whose sides lead to different types, or one side alone, gives none; so do the `_Turnover` row's `BalancedAccount_Key`, `ВалютаBalanced_Key` and `ПодразделениеBalanced_Key` (no pair of that name) and the subconto tables' `Type_Key` / `ExtDimensionType…_Key` (no navigation to the subconto type declared) — those expanded entities still read schema-less. Measured on БП 3.0: 9 navigations more (`Account`, `Валюта`, `Подразделение` of `Хозрасчетный`'s `_Balance`, `_Turnover` and `_BalanceAndTurnover`), 421 in all; УТ 11.5 has no accounting register and is unchanged.

  **Migration:** regenerate `__metadata.json` (`1c-odata generate`) or refetch a cached index to get them — an older index still loads and reads those expanded dimensions schema-less, as before.

- [#351](https://github.com/hacker-cb/1c-odata/pull/351) [`e4caa09`](https://github.com/hacker-cb/1c-odata/commit/e4caa091a33948e650e5485a099b9a61aa92eef7) Thanks [@hacker-cb](https://github.com/hacker-cb)! - The input of a codegen run is checked on every path, not only in `loadConfig` ([#346](https://github.com/hacker-cb/1c-odata/issues/346)):

  - **Target names are file names.** A target's name becomes `metadata/<name>.xml` and `generated/<name>/`, and was not checked: the targets `trade` and `archive/../trade` both wrote `metadata/trade.xml` — downloaded in parallel — and one of them was generated from the other base's metadata. Now a name is letters (Cyrillic too), digits, `_`, `.` and `-` only, with no `.` at either end, no `..`, not a device name Windows reserves (`con`, `nul`, `com1`, … — alone or before a dot, as in `con.trade`), and short enough for `<name>.xml` to fit 255 bytes; two names that differ only in case or Unicode form — one file on macOS and Windows — are refused too.
  - **`targets` is an object.** A JSON config with `targets: [{ connection }]` passed, and the index became the target's name: `metadata/0.xml`, reachable only as `-t 0`.
  - **A config from code.** `runFetch` and `runGenerate` now check every target as `loadConfig` does — the connection by `validateConnection`, `include`, `fetchRetry` — before any target is fetched or generated: `include: true` was taken for "no whitelist" and the whole base generated, a bad `include` on a later target stopped the run after the earlier ones were written, and a cached target skipped the check. `generate()` from `@1c-odata/cli/codegen` checks `include` too. A single glob as a bare string still works, as a list of one.

  - **`shape` keys besides the two modes.** `runGenerate` spread the whole `connection.shape` into the codegen options, so a `shape: { int64Mode: 'string', metadata: false }` — which `validateConnection` lets through, unknown keys being no error — overrode the `$metadata` XML read from the file. Only `int64Mode` and `dateMode` are taken now.

  `loadConfig`, `runFetch` and `runGenerate` throw an `InvalidArgumentError` — `argument: 'targets'` naming the target for a name or a non-object `targets` (`targets: []` included, no longer "declare at least one target"), the field's own `argument` prefixed with `Target "<name>":` for the rest; `generate()` throws it with `argument: 'include'`.

  Migration: a config passed to `runFetch` / `runGenerate` from code needs connections `loadConfig` would take — but for an empty password, which they still take — and at least one target. Rename a target whose name holds `/`, `\`, a space or another character outside the set above (the `metadata/<name>.xml` file and the `generated/<name>/` directory follow the new name — move or re-fetch them); write `targets` as an object keyed by name.

- [#312](https://github.com/hacker-cb/1c-odata/pull/312) [`2ba7a2b`](https://github.com/hacker-cb/1c-odata/commit/2ba7a2b165ddd8bd834b0fbad5751eb56a592c8a) Thanks [@hacker-cb](https://github.com/hacker-cb)! - `1c-odata fetch` takes a `fetchRetry` option, config-level and per target, like `fetchTimeout` ([#310](https://github.com/hacker-cb/1c-odata/issues/310)). Since [#304](https://github.com/hacker-cb/1c-odata/issues/304) the `$metadata` download retries a network failure or a `502` / `503` up to 3 times (`DEFAULT_METADATA_RETRY_POLICY`), and `fetchTimeout` bounds each attempt — a stand answering `503` slowly held a target for up to 4 × `fetchTimeout` plus the pauses between attempts, with no way back to one attempt. `fetchRetry: false` makes a single attempt; a `RetryPolicy` replaces the default (`{ ...DEFAULT_METADATA_RETRY_POLICY, maxRetries: 1 }`); a per-target value, `false` included, beats the config-level one; `fetchTimeout` still bounds each attempt. `loadConfig` checks it and names the target and the field of an invalid one.

  Migration for programmatic `runFetch`: a target's `fetchRetry: null` used to fall back to the config-level value; it is now refused like any invalid policy — leave the field out to inherit.

- [#343](https://github.com/hacker-cb/1c-odata/pull/343) [`36ce799`](https://github.com/hacker-cb/1c-odata/commit/36ce799afdbb9e1ff08636d86d3d5486e817993a) Thanks [@hacker-cb](https://github.com/hacker-cb)! - `1c-odata generate` refuses a `$metadata` whose names are not 1С identifiers, and never writes outside the target's directory ([#338](https://github.com/hacker-cb/1c-odata/issues/338)). Codegen put the names of the EDMX into the paths of the files it writes (`<kind>/<Name>.ts`) and into the generated TypeScript as they were: an EntityType named `Catalog_../../../x` wrote a file outside `generated/`, a quote or a brace in a property or navigation name became code compiled into your app. 1С never sends such a name, so one only comes from a `$metadata` that is not 1С's — a tampered reply over `http://`, a compromised server.

  Now `generate()` checks every name and type reference of the model — types, properties, navigations, enum members, entity sets, function imports and their parameters, the namespace by its dotted parts — against a 1С identifier (letters, digits, `_`, not starting with a digit — Unicode's identifier classes, as TypeScript takes them; never `__proto__`) before emitting anything, and throws a `MetadataError` naming the offenders (the first ten) and where each stands; nothing is written. `writeFiles` refuses, before writing any file, a path that resolves outside the target's directory or holds a NUL byte, and two paths that differ by case or Unicode normalization alone (one file on macOS or Windows, which the parallel writes raced for). An entity whose file would be its folder's `index.ts` (`Catalog_Index`) is refused too, instead of being overwritten by the folder's re-exports, and a navigation target or association end must be a type of the schema's own namespace. Every name of the УТ 11.5 and БП 3.0 snapshots passes, and their files differ by more than case.

  **Migration:** none for a 1С `$metadata`. A hand-made EDMX whose names are not identifiers — an enum member `has space`, which `enums.ts` used to quote — is now refused: rename it in the EDMX.

- [#347](https://github.com/hacker-cb/1c-odata/pull/347) [`45c12e5`](https://github.com/hacker-cb/1c-odata/commit/45c12e5e2b5e8d32616f991bb3ab9d881c462bdc) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Generation fails loudly where it used to produce a broken or stale target ([#344](https://github.com/hacker-cb/1c-odata/issues/344)).

  - `parseEdmx` (so `fetchMetadataIndex`, `createDynamicClient` and `1c-odata generate`) refuses an `EntityType`, `PropertyRef`, `NavigationProperty`, `ComplexType`, `EnumType` or its `Member`, `Association`, `EntitySet` or `FunctionImport` without a `Name` (or with an empty one), as it already did for a `Property` or a `Parameter` — and so a `NavigationProperty` without its `Relationship` / `FromRole` / `ToRole`, an `Association` `End` without its `Role` / `Type` / `Multiplicity`, an `EntitySet` without its `EntityType` — with a `MetadataError` naming the element and the attribute. Each became the string `"undefined"`: a declaration or a reference the EDMX never named.
  - `1c-odata generate` refuses, as the name of an entity, complex or enum type or a reference to one, what TypeScript refuses there (`class`, `string`, `undefined`, strict-mode `eval` / `arguments`, …) — `export interface class` does not compile — and the names generated files use for something else (`Date`, an `Edm.DateTime` in `dateMode: 'date'`; `Guid`, `Entity`, `ValueStorage`, `Functions`, `Promise`), which such a type would shadow; it names them like any other name that is not a 1С identifier.
  - `writeFiles` refuses, before writing anything, a path segment Windows opens as a device whatever its extension (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`): `Catalog_CON` would have become `catalogs/CON.ts`.
  - `__metadata.json`, the cache marker that lets the next `generate` skip an up-to-date target, is removed first and written last, once every other file has landed, through a temporary file renamed over it (with `--metadata-only` the old one stays until the new one is whole): a write that failed left a marker over an incomplete set, and the next run skipped it as up to date; and an interrupted write no longer leaves `loadMetadataIndex` a truncated file.

  Every name of the УТ 11.5 and БП 3.0 snapshots passes; none of their paths is a device name.

  **Migration:** none for a 1С `$metadata`. A hand-made EDMX now refused — an element without its `Name` or a reference attribute, a type named `class` or `Date` (refused whatever `dateMode`) — is fixed in the EDMX.

- [#342](https://github.com/hacker-cb/1c-odata/pull/342) [`c2c8926`](https://github.com/hacker-cb/1c-odata/commit/c2c89269208626cff4254d8eb3c8d8e18fcabb6f) Thanks [@hacker-cb](https://github.com/hacker-cb)! - The generated TypeScript type of a register's virtual table row declares the dimensions an `$expand` of it brings ([#332](https://github.com/hacker-cb/1c-odata/issues/332)). `1c-odata generate` emitted a `<Reg>_Balance` / `_Turnover` / … row in `complex-types.ts` with its properties only — `Номенклатура_Key`, but no `Номенклатура` — while an entity declares `<NP>?: <Target> | null` for each navigation property. So `query<AccumulationRegister_ТоварыНаСкладах_Balance>('AccumulationRegister_ТоварыНаСкладах/Balance()').expand('Номенклатура')` failed type-checking, though the request works and the runtime reads the expanded entity with its schema.

  Now each such row type declares, after its properties, every navigation `__metadata.json` records for it (`EntitySchema.navigation` — the source the runtime parses the expanded entity by; one index, built once, feeds both files) as `<X>?: <Target> | null` (`<X>?: <Target>[]` for a collection navigation), the target imported from the connection root `index.ts` as an entity file imports it. Nothing else changes: no field is renamed or removed, and a row property never shares a navigation's name (the index gives none where it would). Measured: 1012 fields on УТ 11.5 (+86 KB, ≈0.5 % of the generated files), 421 on БП 3.0 (+33 KB, ≈0.2 %) — an accounting register's `Account` / `Валюта` / `Подразделение` among them (`AccountingRegister_Хозрасчетный_Balance` gets `Account?: ChartOfAccounts_Хозрасчетный | null`); both compile under `tsc --noEmit`.

  A navigation whose target no entity file declares is `<X>?: unknown`, as on an entity. 1С declares every navigation of a register's record type `0..1`, so on the snapshots each field is `<Target> | null`.

  **Migration:** regenerate (`1c-odata generate`). A row type's `keyof` now holds the navigation names too — `expand()` and `select()` accept them. An interface of yours that extends a generated row type and declared the expanded dimension itself (`interface Row extends AccumulationRegister_X_Balance { Номенклатура?: Pick<Catalog_Номенклатура, 'Code'> | null }`) no longer compiles against the full target type: drop that field, or `Omit<…, 'Номенклатура'>` it from the base first.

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

- [#337](https://github.com/hacker-cb/1c-odata/pull/337) [`dc0dd1c`](https://github.com/hacker-cb/1c-odata/commit/dc0dd1cd6dc569b9a213eef55003b0517ddfaa79) Thanks [@hacker-cb](https://github.com/hacker-cb)! - `loadConfig` checks the config it is given the way the docs describe ([#334](https://github.com/hacker-cb/1c-odata/issues/334)).

  - A `--config` (`configFile`) path that does not exist fails with `Config file not found: <path>`, before anything is loaded. c12 reports the path it looked for even when nothing is there, so a mistyped `1c-odata fetch --config ./typo.ts` ran on the targets of a `.1c-odatarc` in the project, or — with no rc file — failed with `must declare at least one target`; c12 also fell back to a file of the same name under `.config/`. The path is taken as written, or with an extension c12 loads appended (`--config ./custom.config` finds `custom.config.ts`); a directory, or a file with no extension, is refused by name. Without `--config`, a project whose targets come from a `.1c-odatarc` alone still loads, and `LoadResult.configFile` names that rc file; with neither a config file nor an rc file the error is `No 1c-odata.config.{ts,js,mjs} found in <cwd>`.
  - A `NODE_ENV` set in `.env` / `.env.local` selects the `$production` / `$env.<name>` layer. c12 read `NODE_ENV` before it loaded those files, so only a `NODE_ENV` exported in the shell did. The files are now loaded first; a variable already set in the process environment still wins over both, and `.env.local` over `.env`. A second `loadConfig` in one process drops what the first loaded from its files (unless changed since), so another project's call no longer inherits them, and a value the caller set between the calls is no longer overwritten; calls made at once run one after another.
  - A target's `include` must be a list of non-empty strings with no whitespace at their ends (`[]` stays valid: no whitelist). `include: true` from an rc file or untyped JS passed, and the name filter took it for "no whitelist" — `1c-odata generate` emitted the whole base. Now `loadConfig` throws an `InvalidArgumentError` (`argument: 'include'`) naming the target, and the entry for a bad element. A single glob given as a bare string — `targets.trade.include=Catalog_*` in a `.1c-odatarc` — still works, as the filter always took it: `loadConfig` hands it on as a list of one.

- [#328](https://github.com/hacker-cb/1c-odata/pull/328) [`d575f92`](https://github.com/hacker-cb/1c-odata/commit/d575f92a62fb5e547127bbdb42547aed30a1f90d) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Config layers replace a list instead of concatenating it ([#321](https://github.com/hacker-cb/1c-odata/issues/321)). `loadConfig` merged the layers of `1c-odata.config.ts` — `$production` / `$env.<name>` under `NODE_ENV`, `extends`, the rc file — with c12's default, which joins arrays: a base `fetchRetry.retryableStatuses: [503]` under a `$production` of `[502]` gave `[502, 503]`, a `targets.<name>.include` from an environment layer widened the base list instead of replacing it, and `[]` removed nothing. Now objects still merge key by key, and a list is taken whole from the highest layer that sets it — `[]` empties it. The top-level `extends` lists are still joined, so a `$production` with an `extends` of its own loads the base config's layers too.

  Also: `1c-odata fetch` names the failing target on every error. It left the `fetch failed for target "<name>":` prefix off where the message held `"<name>"` anywhere — the quoted body of a response included, so a target named `status` failing with a 503 `application/problem+json` that carried `"status"` gave an error with no target in it. Whether the prefix is there is now recorded, not searched for in the message.

- [#324](https://github.com/hacker-cb/1c-odata/pull/324) [`c350a63`](https://github.com/hacker-cb/1c-odata/commit/c350a6330728fa54a73f221b844786e191f5ce70) Thanks [@hacker-cb](https://github.com/hacker-cb)! - With `include`, the types named by the properties of a ComplexType a kept set's function returns are kept too ([#317](https://github.com/hacker-cb/1c-odata/issues/317)). The dependency closure (`buildMetadataIndex({ filter })`, `fetchMetadataIndex` / `createDynamicClient` with a `filter`, `1c-odata generate` with `include`) added a function's return type only after its walk over ComplexType properties had ended, so a type reached only through such a return type was dropped: with `include: ['AccountingRegister_Хозрасчетный']` on БП 3.0, `…_ExtDimensions` and `…_RecordsWithExtDimensions` were kept but `PointInTime`, the type of their `PointInTime` property, was not — the generated `complex-types.ts` referenced a type it never emitted and failed to compile, and the index held no schema for it, so `PointInTime.Date` was read by the date heuristic. The return types are now walked inside the closure's fixed point. Without `include` the generated types and the index are unchanged; only the `closure` debug section of `__metadata.json` (and the list `1c-odata generate` prints) now names such a type among the additions, with the property that pulled it.

- Updated dependencies [[`bbe1bdb`](https://github.com/hacker-cb/1c-odata/commit/bbe1bdba7274b2e7490e967319fb215ec79ab306), [`fcdde12`](https://github.com/hacker-cb/1c-odata/commit/fcdde12fc50dccaeffc7a41a4ef88e98ba27f0eb), [`c350a63`](https://github.com/hacker-cb/1c-odata/commit/c350a6330728fa54a73f221b844786e191f5ce70), [`45c12e5`](https://github.com/hacker-cb/1c-odata/commit/45c12e5e2b5e8d32616f991bb3ab9d881c462bdc), [`0a18b11`](https://github.com/hacker-cb/1c-odata/commit/0a18b11d5f89946fdda2a384391a919d79d84b5e), [`e0c77df`](https://github.com/hacker-cb/1c-odata/commit/e0c77dff8c58f8ff0fd59e3a6b1be430d4922298), [`7e7129d`](https://github.com/hacker-cb/1c-odata/commit/7e7129dde5374ec09c9c2c8fba490d6157507269), [`3c9a9ed`](https://github.com/hacker-cb/1c-odata/commit/3c9a9edc41e16ff8dbd5c80aa0922a5f607c9d79), [`d955f6b`](https://github.com/hacker-cb/1c-odata/commit/d955f6b135564185a62e7eef8434dc77b1c248b0), [`6818921`](https://github.com/hacker-cb/1c-odata/commit/6818921ad2784f919841b6625822015309a4019b), [`6818921`](https://github.com/hacker-cb/1c-odata/commit/6818921ad2784f919841b6625822015309a4019b), [`4531697`](https://github.com/hacker-cb/1c-odata/commit/4531697f698ce22964df6da88faa8bcaebcb024b), [`e23ad6c`](https://github.com/hacker-cb/1c-odata/commit/e23ad6cce60dd7077cc4d4b521dd59ee111aefb8), [`60c8278`](https://github.com/hacker-cb/1c-odata/commit/60c82789df54ae352e6c58c4da9a772a52ee0270), [`cbb1d50`](https://github.com/hacker-cb/1c-odata/commit/cbb1d507ae2f1fe3c1e8c1a4b27c0b75b1871df8), [`97c8a86`](https://github.com/hacker-cb/1c-odata/commit/97c8a86acec9c41c3b39457e191be3d041611be7), [`cbb1d50`](https://github.com/hacker-cb/1c-odata/commit/cbb1d507ae2f1fe3c1e8c1a4b27c0b75b1871df8), [`5749192`](https://github.com/hacker-cb/1c-odata/commit/574919252281f4250df34e8f3711fd7f729250c7), [`2ba7a2b`](https://github.com/hacker-cb/1c-odata/commit/2ba7a2b165ddd8bd834b0fbad5751eb56a592c8a), [`829bfc5`](https://github.com/hacker-cb/1c-odata/commit/829bfc5f5dcb6596a7ba81a1d15d126ff3e8277e), [`6a712da`](https://github.com/hacker-cb/1c-odata/commit/6a712dacd43fcb80596a3bd1d7db5563905f3ad8), [`7e7129d`](https://github.com/hacker-cb/1c-odata/commit/7e7129dde5374ec09c9c2c8fba490d6157507269), [`f433f82`](https://github.com/hacker-cb/1c-odata/commit/f433f820d62bf16f5af7f3d43ded47e8ed21148f), [`2d6c2b7`](https://github.com/hacker-cb/1c-odata/commit/2d6c2b73d2351525a27aa4e209cb4c1a264c26fa), [`4958e91`](https://github.com/hacker-cb/1c-odata/commit/4958e91830f766b398ef66befac0ca08f063d1e9), [`4958e91`](https://github.com/hacker-cb/1c-odata/commit/4958e91830f766b398ef66befac0ca08f063d1e9), [`60c8278`](https://github.com/hacker-cb/1c-odata/commit/60c82789df54ae352e6c58c4da9a772a52ee0270), [`4f500c9`](https://github.com/hacker-cb/1c-odata/commit/4f500c90f226f96d103f0daf032b131fa4047e06), [`db7024b`](https://github.com/hacker-cb/1c-odata/commit/db7024b5919fa1d4aedfdf07d7d7a0a86a6f8c97), [`904ccfb`](https://github.com/hacker-cb/1c-odata/commit/904ccfbebb3a2334583776dac18a2ca159a1d0e5), [`9da657e`](https://github.com/hacker-cb/1c-odata/commit/9da657e2e16e8d719ff6f93a0dd28245145edb04), [`3c9a9ed`](https://github.com/hacker-cb/1c-odata/commit/3c9a9edc41e16ff8dbd5c80aa0922a5f607c9d79)]:
  - @1c-odata/metadata@0.13.0
  - @1c-odata/client@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies [[`b941e19`](https://github.com/hacker-cb/1c-odata/commit/b941e19ad30478fa98642a609b5d20692e6dc175), [`b80c9e8`](https://github.com/hacker-cb/1c-odata/commit/b80c9e85a963feca8bbd7d26c8580b10efbb59cd), [`b80c9e8`](https://github.com/hacker-cb/1c-odata/commit/b80c9e85a963feca8bbd7d26c8580b10efbb59cd), [`b941e19`](https://github.com/hacker-cb/1c-odata/commit/b941e19ad30478fa98642a609b5d20692e6dc175)]:
  - @1c-odata/client@0.12.0
  - @1c-odata/metadata@0.12.0

## 0.11.1

### Patch Changes

- Updated dependencies [[`687d1b4`](https://github.com/hacker-cb/1c-odata/commit/687d1b46b1a6e576ab0d6c8a81c57768cd4b833c)]:
  - @1c-odata/client@0.11.1
  - @1c-odata/metadata@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [[`46a34c1`](https://github.com/hacker-cb/1c-odata/commit/46a34c1a9235262a03ddf957950cab88fa6732ae), [`f3d172d`](https://github.com/hacker-cb/1c-odata/commit/f3d172d131178aa0515f53eb943debe43ee14b71), [`aa0b7c9`](https://github.com/hacker-cb/1c-odata/commit/aa0b7c94ec502e24dd20c2d513385cd953c2fdae), [`815c221`](https://github.com/hacker-cb/1c-odata/commit/815c221cbf3e596039bb5c7a595c365bc8656a8d), [`e629dcc`](https://github.com/hacker-cb/1c-odata/commit/e629dccc502d43baf73d40ddaa2cb67726f9b24f), [`f79571c`](https://github.com/hacker-cb/1c-odata/commit/f79571c6aca37e8bc3f03c3d71545c9f87dadd61), [`f3d172d`](https://github.com/hacker-cb/1c-odata/commit/f3d172d131178aa0515f53eb943debe43ee14b71), [`f3d172d`](https://github.com/hacker-cb/1c-odata/commit/f3d172d131178aa0515f53eb943debe43ee14b71)]:
  - @1c-odata/client@0.11.0
  - @1c-odata/metadata@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [[`7107749`](https://github.com/hacker-cb/1c-odata/commit/71077490251dd188f72fde6e28be5be50a69d6dc), [`e57da5a`](https://github.com/hacker-cb/1c-odata/commit/e57da5ac51a9bfde50071c58ae5e83cee789c1ae), [`7f48030`](https://github.com/hacker-cb/1c-odata/commit/7f48030e7156536b2f05afe469f721d866a4c7cf), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b37d5e2`](https://github.com/hacker-cb/1c-odata/commit/b37d5e22700755823969638a2044a199bfa44bf9), [`b09961c`](https://github.com/hacker-cb/1c-odata/commit/b09961cb9fa556462bc95b2163bbdda00f297fb5), [`fdbd37c`](https://github.com/hacker-cb/1c-odata/commit/fdbd37c0ba36a9857a509dc2c89d989cb9eeda9b)]:
  - @1c-odata/client@0.10.0
  - @1c-odata/metadata@0.10.0

## 0.9.1

### Patch Changes

- Updated dependencies [[`5b7df24`](https://github.com/hacker-cb/1c-odata/commit/5b7df24d16b07d8c6775a589523c3ac09efdd67f), [`6c9aa0d`](https://github.com/hacker-cb/1c-odata/commit/6c9aa0dcb153d1ba3b6a308651d90c40685d688c), [`6dd16fe`](https://github.com/hacker-cb/1c-odata/commit/6dd16fe27544cd8fcf7d612a2773331a974d74dd), [`8d973aa`](https://github.com/hacker-cb/1c-odata/commit/8d973aa5cf636d8d214bb1fbb99f9fe1e62d08d2)]:
  - @1c-odata/client@0.9.1
  - @1c-odata/metadata@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies [[`496ab3d`](https://github.com/hacker-cb/1c-odata/commit/496ab3d631da878443a418b22958875889e0a23c), [`81ee92b`](https://github.com/hacker-cb/1c-odata/commit/81ee92b7885c2082b467558773743ecc7c9e49f0), [`29996ce`](https://github.com/hacker-cb/1c-odata/commit/29996ce439d8651d36480d5791a0bbb65b3fd97e), [`1f23acd`](https://github.com/hacker-cb/1c-odata/commit/1f23acd3d1f12965fb6e70fa0b9c54f0c5e8c7b7), [`28ddb8a`](https://github.com/hacker-cb/1c-odata/commit/28ddb8ae0d03ed02784b654645c544225e9660dd), [`59ace8d`](https://github.com/hacker-cb/1c-odata/commit/59ace8d4599602d21b65f416239f515a2c57f610), [`bc82f74`](https://github.com/hacker-cb/1c-odata/commit/bc82f740a603a3df4f20be876ab86d3a135c73fe)]:
  - @1c-odata/client@0.9.0
  - @1c-odata/metadata@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies [[`7432911`](https://github.com/hacker-cb/1c-odata/commit/7432911062c53652241da8f86d45b0358c6c7e56), [`d717164`](https://github.com/hacker-cb/1c-odata/commit/d7171641b4eaa907d3b859b61ff9f554e2559aa4), [`a2334fd`](https://github.com/hacker-cb/1c-odata/commit/a2334fd33035bd6f55b6ae5c8d477b9b116982c2)]:
  - @1c-odata/client@0.8.0
  - @1c-odata/metadata@0.8.0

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
  - @1c-odata/metadata@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies []:
  - @1c-odata/client@0.6.0
  - @1c-odata/metadata@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [[`bc33cc0`](https://github.com/hacker-cb/1c-odata/commit/bc33cc0733238ee241d3106b9854c78bf02fb62b)]:
  - @1c-odata/client@0.5.0
  - @1c-odata/metadata@0.5.0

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
  - @1c-odata/metadata@0.4.1

## 0.4.0

### Minor Changes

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

- [#34](https://github.com/hacker-cb/1c-odata/pull/34) [`62213ab`](https://github.com/hacker-cb/1c-odata/commit/62213ab3a360e42343fec7e3a02064d07bf205a7) Thanks [@hacker-cb](https://github.com/hacker-cb)! - `1c-odata generate --include` now narrows the emitted `__metadata.json` to the same dependency closure as the generated `.ts` files. Previously an `include` run emitted narrowed TypeScript but a full-base `__metadata.json`, so the runtime index described entities that had no generated types — diverging from `fetchMetadataIndex(conn, { filter })` and bloating metadata-only builds on large bases. The codegen and live-fetch index now agree for the same filter, restoring the "all schema sources produce identical runtime behavior" invariant. With no `include` the output is byte-identical to before.

- [#21](https://github.com/hacker-cb/1c-odata/pull/21) [`74e71e1`](https://github.com/hacker-cb/1c-odata/commit/74e71e19e47ea42b3f30e76ee4025ffecda29912) Thanks [@hacker-cb](https://github.com/hacker-cb)! - `1c-odata fetch` now downloads each target's `$metadata` concurrently (bounded to 4 in flight) instead of one base at a time. Fetching all targets previously paid the sum of every base's download latency; it now completes in roughly the slowest single base's time. Every target is still attempted when one fails (best-effort rather than stopping at the first error), and the first failure in target order is reported with its typed error identity (`HTTPError` / `PermissionError` / …) preserved.

- Updated dependencies [[`70cef5e`](https://github.com/hacker-cb/1c-odata/commit/70cef5e9066422c15871874b47f79cb06efdc777), [`8a09e92`](https://github.com/hacker-cb/1c-odata/commit/8a09e92b7422e4e855b1b3e9bf726f61bcd53d9b), [`27c207a`](https://github.com/hacker-cb/1c-odata/commit/27c207a770b6969872db5f07b7a334574313a12a), [`4415ac4`](https://github.com/hacker-cb/1c-odata/commit/4415ac4dae057a5c5131aad18ddedc0a7ba738de), [`c48e6dc`](https://github.com/hacker-cb/1c-odata/commit/c48e6dcb661ddbd30a715f9292c36723fa900197), [`f065038`](https://github.com/hacker-cb/1c-odata/commit/f0650388106795f5754d2f77574cfee8d45f50f9), [`968a14e`](https://github.com/hacker-cb/1c-odata/commit/968a14e3c52e70026a1c4eae5336d63c0ca386b3), [`b1507e8`](https://github.com/hacker-cb/1c-odata/commit/b1507e8c98bba793527cfdb8a07059b06628f983)]:
  - @1c-odata/client@0.4.0
  - @1c-odata/metadata@0.4.0

## 0.3.0

### Minor Changes

- [#7](https://github.com/hacker-cb/1c-odata/pull/7) [`2867f7d`](https://github.com/hacker-cb/1c-odata/commit/2867f7d987c18d26bc1b43cadc4cf16c40c7edce) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Codegen now consumes `@1c-odata/metadata` for EDMX parsing, schema analysis, and the runtime sections of `__metadata.json` (`buildMetadataIndex` is the single source of truth shared with runtime consumers; emitted JSON is byte-identical). Dependency changes: `fast-xml-parser` moved to `@1c-odata/metadata`, which is now a dependency of the CLI. The public API (`1c-odata` binary, `@1c-odata/cli/codegen` exports) is unchanged; only unsupported deep imports of internal parser/analysis modules would need updating.

- [#9](https://github.com/hacker-cb/1c-odata/pull/9) [`39e3003`](https://github.com/hacker-cb/1c-odata/commit/39e3003a1f287d0cf21ed519699379cc04774c1e) Thanks [@hacker-cb](https://github.com/hacker-cb)! - `1c-odata generate --metadata-only` emits just `__metadata.json` (no TypeScript files) — a pinned runtime schema for `validateOnWrite` / date / Int64 parsing without generating thousands of types and without fetching `$metadata` at process startup. The flag participates in the smart-skip input hash, so switching modes regenerates correctly.

### Patch Changes

- Updated dependencies [[`2867f7d`](https://github.com/hacker-cb/1c-odata/commit/2867f7d987c18d26bc1b43cadc4cf16c40c7edce), [`0fff3c8`](https://github.com/hacker-cb/1c-odata/commit/0fff3c877f31526af8301646f3aa9663f5907f7c), [`39e3003`](https://github.com/hacker-cb/1c-odata/commit/39e3003a1f287d0cf21ed519699379cc04774c1e), [`39e3003`](https://github.com/hacker-cb/1c-odata/commit/39e3003a1f287d0cf21ed519699379cc04774c1e), [`39e3003`](https://github.com/hacker-cb/1c-odata/commit/39e3003a1f287d0cf21ed519699379cc04774c1e)]:
  - @1c-odata/metadata@0.3.0
  - @1c-odata/client@0.3.0

## 0.2.0

### Minor Changes

- [#5](https://github.com/hacker-cb/1c-odata/pull/5) [`7383109`](https://github.com/hacker-cb/1c-odata/commit/73831096eefbc3fa45b30874b69221d3cc58f244) Thanks [@hacker-cb](https://github.com/hacker-cb)! - **Reject `NaN` / `Infinity` in numeric literals (silent data loss fix).**

  `$filter` numeric operators (`eq`, `gt`, `add`, etc.) and `FunctionImport` argument
  serialization previously formatted `NaN` / `+Infinity` / `-Infinity` as the bare
  strings `NaN` / `Infinity` / `-Infinity`. None of these are valid OData V3 literals
  — 1С either rejected them with HTTP 400 or (in the worst case) returned spurious
  results as if the comparison had been dropped.

  These three values now throw `InvalidArgumentError` synchronously when constructing
  the query, with `argument` pointing at the offending field name or FI parameter.

  **Migration:**

  - Code paths that always pass finite numbers are unaffected.
  - Callers that derive numeric inputs from reductions over potentially-empty arrays
    (e.g. `Math.max(...arr)` → `-Infinity` when `arr === []`) must guard before
    passing the value to the DSL.

  **Also removes `mapResponseToError` from the public API.**

  This helper was exported from `@1c-odata/client` but never listed in `STABILITY.md`.
  It is now `@internal` — still used by the library's transport internally, but no
  longer part of the documented surface. The 1С platform-specific error decision
  tree (500+code"-1" → `BusinessError`, 401 → `PermissionError`, 412 →
  `ConcurrencyError`, etc.) is still applied automatically to every request; consumers
  catch the resulting typed `ODataError` subclass as before.

  If you imported `mapResponseToError` directly, replace it with a `try { ... } catch (e) { if (e instanceof BusinessError) ... }` flow at the call site.

### Patch Changes

- Updated dependencies [[`7383109`](https://github.com/hacker-cb/1c-odata/commit/73831096eefbc3fa45b30874b69221d3cc58f244)]:
  - @1c-odata/client@0.2.0

## 0.1.0

### Minor Changes

- [#2](https://github.com/hacker-cb/1c-odata/pull/2) [`ee75158`](https://github.com/hacker-cb/1c-odata/commit/ee75158ff4e8b3b57fb1e17963ae1fc3621c42f8) Thanks [@hacker-cb](https://github.com/hacker-cb)! - Initial public release. API is pre-1.0 and unstable — see [STABILITY.md](https://github.com/hacker-cb/1c-odata/blob/master/STABILITY.md) for the semver policy, public surface, and error / connection / codegen contracts.

### Patch Changes

- Updated dependencies [[`ee75158`](https://github.com/hacker-cb/1c-odata/commit/ee75158ff4e8b3b57fb1e17963ae1fc3621c42f8)]:
  - @1c-odata/client@0.1.0
