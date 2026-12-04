---
'@1c-odata/metadata': minor
'@1c-odata/cli': minor
---

Generation fails loudly where it used to produce a broken or stale target (#344).

- `parseEdmx` (so `fetchMetadataIndex`, `createDynamicClient` and `1c-odata generate`) refuses an `EntityType`, `PropertyRef`, `NavigationProperty`, `ComplexType`, `EnumType` or its `Member`, `Association`, `EntitySet` or `FunctionImport` without a `Name` (or with an empty one), as it already did for a `Property` or a `Parameter` — and so a `NavigationProperty` without its `Relationship` / `FromRole` / `ToRole`, an `Association` `End` without its `Role` / `Type` / `Multiplicity`, an `EntitySet` without its `EntityType` — with a `MetadataError` naming the element and the attribute. Each became the string `"undefined"`: a declaration or a reference the EDMX never named.
- `1c-odata generate` refuses, as the name of an entity, complex or enum type or a reference to one, what TypeScript refuses there (`class`, `string`, `undefined`, strict-mode `eval` / `arguments`, …) — `export interface class` does not compile — and the names generated files use for something else (`Date`, an `Edm.DateTime` in `dateMode: 'date'`; `Guid`, `Entity`, `ValueStorage`, `Functions`, `Promise`), which such a type would shadow; it names them like any other name that is not a 1С identifier.
- `writeFiles` refuses, before writing anything, a path segment Windows opens as a device whatever its extension (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`): `Catalog_CON` would have become `catalogs/CON.ts`.
- `__metadata.json`, the cache marker that lets the next `generate` skip an up-to-date target, is removed first and written last, once every other file has landed, through a temporary file renamed over it (with `--metadata-only` the old one stays until the new one is whole): a write that failed left a marker over an incomplete set, and the next run skipped it as up to date; and an interrupted write no longer leaves `loadMetadataIndex` a truncated file.

Every name of the УТ 11.5 and БП 3.0 snapshots passes; none of their paths is a device name.

**Migration:** none for a 1С `$metadata`. A hand-made EDMX now refused — an element without its `Name` or a reference attribute, a type named `class` or `Date` (refused whatever `dateMode`) — is fixed in the EDMX.
