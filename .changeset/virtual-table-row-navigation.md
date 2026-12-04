---
'@1c-odata/metadata': minor
'@1c-odata/cli': minor
---

A dimension an `$expand` brings into a register's virtual table row is read with its own schema (#318). A `<Reg>_Balance` / `_Turnover` / `_BalanceAndTurnover` / … row is a ComplexType, which 1С declares without navigation properties — a dimension there is only `<X>_Key` — yet `query('<Reg>/Balance()').expand('Номенклатура')` — `<Reg>/Balance()?$expand=Номенклатура` — sends the entity under `Номенклатура`, beside `Номенклатура_Key` (checked live, УТ 11.5). The index recorded no navigation for the row, so the parser read the expanded entity schema-less: an `Edm.Int64` stayed the wire string, `Edm.DateTime` went by the heuristic.

`buildMetadataIndex` (so `fetchMetadataIndex`, `createDynamicClient` and codegen's `__metadata.json`) now gives each ComplexType a read function bound to a register's set returns (the `FunctionImport`'s `ReturnType`, as `MetadataIndex.functions` records it) the navigation `<X>` of the register's `<type>_RecordType` for each `<X>_Key` it has and no property `<X>` — `EntitySchema.navigation`, as on an EntityType, only where its target is in the index. A `_Key` whose record type declares no navigation of that name gets none, and that expanded dimension still reads schema-less (an accounting register's dimensions split by side are the next note's, #330); a row type two registers return with different navigations gets none either. Measured: 1012 navigations on УТ 11.5 (+123 KB, ≈1 % of `__metadata.json`), 412 on БП 3.0 (+48 KB, ≈0.4 %); the rest of the file is unchanged.

**Migration:** regenerate `__metadata.json` (`1c-odata generate`) or refetch a cached index to get it — an older index still loads and reads such an expanded dimension schema-less, as before. With a new one, an expanded dimension's `Edm.Int64` is converted per `int64Mode` (a `number`, or a `bigint`; `'string'` keeps it the wire string) and its `Edm.DateTime` per `dateMode`.
