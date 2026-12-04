---
'@1c-odata/cli': minor
---

The generated TypeScript type of a register's virtual table row declares the dimensions an `$expand` of it brings (#332). `1c-odata generate` emitted a `<Reg>_Balance` / `_Turnover` / … row in `complex-types.ts` with its properties only — `Номенклатура_Key`, but no `Номенклатура` — while an entity declares `<NP>?: <Target> | null` for each navigation property. So `query<AccumulationRegister_ТоварыНаСкладах_Balance>('AccumulationRegister_ТоварыНаСкладах/Balance()').expand('Номенклатура')` failed type-checking, though the request works and the runtime reads the expanded entity with its schema.

Now each such row type declares, after its properties, every navigation `__metadata.json` records for it (`EntitySchema.navigation` — the source the runtime parses the expanded entity by; one index, built once, feeds both files) as `<X>?: <Target> | null` (`<X>?: <Target>[]` for a collection navigation), the target imported from the connection root `index.ts` as an entity file imports it. Nothing else changes: no field is renamed or removed, and a row property never shares a navigation's name (the index gives none where it would). Measured: 1012 fields on УТ 11.5 (+86 KB, ≈0.5 % of the generated files), 421 on БП 3.0 (+33 KB, ≈0.2 %) — an accounting register's `Account` / `Валюта` / `Подразделение` among them (`AccountingRegister_Хозрасчетный_Balance` gets `Account?: ChartOfAccounts_Хозрасчетный | null`); both compile under `tsc --noEmit`.

A navigation whose target no entity file declares is `<X>?: unknown`, as on an entity. 1С declares every navigation of a register's record type `0..1`, so on the snapshots each field is `<Target> | null`.

**Migration:** regenerate (`1c-odata generate`). A row type's `keyof` now holds the navigation names too — `expand()` and `select()` accept them. An interface of yours that extends a generated row type and declared the expanded dimension itself (`interface Row extends AccumulationRegister_X_Balance { Номенклатура?: Pick<Catalog_Номенклатура, 'Code'> | null }`) no longer compiles against the full target type: drop that field, or `Omit<…, 'Номенклатура'>` it from the base first.
