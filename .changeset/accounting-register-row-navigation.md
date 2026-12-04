---
'@1c-odata/metadata': minor
'@1c-odata/cli': minor
---

An accounting register's dimension split by side is read with its own schema when an `$expand` brings it into a virtual table row (#330). The register's `<type>_RecordType` declares such a dimension only as a pair — `AccountDr` / `AccountCr`, `ВалютаDr` / `ВалютаCr`, `ПодразделениеDr` / `ПодразделениеCr` — while its `_Balance` / `_Turnover` / `_BalanceAndTurnover` row holds the one `Account_Key`, and `query('AccountingRegister_Хозрасчетный/Balance()').expand('Account')` sends the chart-of-accounts entity under `Account` (checked live, БП 3.0; `$expand=AccountDr` is refused there with 400). The row got no navigation for it, so the expanded account, currency or department read schema-less: an `Edm.Int64` stayed the wire string, `Edm.DateTime` went by the heuristic.

`buildMetadataIndex` (so `fetchMetadataIndex`, `createDynamicClient` and codegen's `__metadata.json`) now gives such a row the navigation `<X>` for its `<X>_Key` where the record type declares both `<X>Dr` and `<X>Cr` and they lead to the same target type. The name is the row's own `<X>_Key`, the pair a declaration; nothing else is derived from a name. A pair whose sides lead to different types, or one side alone, gives none; so do the `_Turnover` row's `BalancedAccount_Key`, `ВалютаBalanced_Key` and `ПодразделениеBalanced_Key` (no pair of that name) and the subconto tables' `Type_Key` / `ExtDimensionType…_Key` (no navigation to the subconto type declared) — those expanded entities still read schema-less. Measured on БП 3.0: 9 navigations more (`Account`, `Валюта`, `Подразделение` of `Хозрасчетный`'s `_Balance`, `_Turnover` and `_BalanceAndTurnover`), 421 in all; УТ 11.5 has no accounting register and is unchanged.

**Migration:** regenerate `__metadata.json` (`1c-odata generate`) or refetch a cached index to get them — an older index still loads and reads those expanded dimensions schema-less, as before.
