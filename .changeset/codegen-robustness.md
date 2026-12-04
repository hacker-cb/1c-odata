---
'@1c-odata/metadata': patch
'@1c-odata/cli': patch
---

Generation fails loudly where it used to produce a broken or stale target (#344).

- `parseEdmx` (so `fetchMetadataIndex`, `createDynamicClient` and `1c-odata generate`) refuses an `EntityType`, `PropertyRef`, `NavigationProperty`, `ComplexType`, `EnumType` or its `Member`, `Association`, `EntitySet` or `FunctionImport` without a `Name` (or with an empty one) with a `MetadataError` naming the element, as it already did for a `Property` or a `Parameter`. Such an element became the name `"undefined"`: a declaration the EDMX never named.
- `1c-odata generate` refuses a TypeScript reserved word (`class`, `string`, `undefined`, …) as the name of an entity, complex or enum type — `export interface class` does not compile — naming it like any other name that is not a 1С identifier.
- `writeFiles` refuses, before writing anything, a path segment Windows opens as a device whatever its extension (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`): `Catalog_CON` would have become `catalogs/CON.ts`.
- `__metadata.json`, the cache marker that lets the next `generate` skip an up-to-date target, is written last, once every other file has landed: a write that failed left a fresh marker over an incomplete set, and the next run skipped it as up to date.

Every name of the УТ 11.5 and БП 3.0 snapshots passes; none of their paths is a device name.
