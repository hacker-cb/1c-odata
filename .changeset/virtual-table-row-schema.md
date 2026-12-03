---
'@1c-odata/client': minor
'@1c-odata/metadata': minor
'@1c-odata/cli': minor
---

The rows of a register's virtual table are read with their schema. `query('InformationRegister_X/SliceLast()')`, `client.register(set).sliceLast()` / `balance()` / `turnovers()` / …, and `client.functions.<Set>.<Function>()` read their rows with the type 1С declares them to have — `Edm.Int64` converted per `int64Mode`, `Edm.DateTime` by the schema rather than the heuristic, a ValueStorage grouped (selected by its halves and read in `minimalmetadata`, as on entity sets), an entity an `$expand` brings with its own schema (on a register's `_Balance` / `_Turnover` / … row, a dimension whose navigation the register's record type declares — #318), and `filter()` typed by the row's fields. Before, every such path was read schema-less: a `Кратность` of `InformationRegister_КурсыВалют/SliceLast()` came back as the string `"1"`, against the `number` codegen types it as.

`buildMetadataIndex` (and so `fetchMetadataIndex`, `createDynamicClient` and the codegen-emitted `__metadata.json`) records the row type of every read function bound to an entity set in a new optional `MetadataIndex.functions` — `{ [set]: { [function]: { type } } }`, from each `FunctionImport`'s `ReturnType="Collection(<ns>.T)"`: the set's own type for `SliceLast` / `SliceFirst`, `<type>_Balance`, `_Turnover`, … for the others (about +3 % to `__metadata.json` on УТ 11.5 / БП 3.0). The key goes last; the rest of the file is unchanged. `parseMetadataIndex` checks its shape; a type it names that the index lacks reads schema-less. **An index without it — a `__metadata.json` generated, or a cache stored, before this release — reads virtual tables schema-less as before until it is regenerated (`1c-odata generate`) or fetched again.**
