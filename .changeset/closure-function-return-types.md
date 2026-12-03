---
'@1c-odata/metadata': patch
'@1c-odata/cli': patch
---

With `include`, the types named by the properties of a ComplexType a kept set's function returns are kept too (#317). The dependency closure (`buildMetadataIndex({ filter })`, `fetchMetadataIndex` / `createDynamicClient` with a `filter`, `1c-odata generate` with `include`) added a function's return type only after its walk over ComplexType properties had ended, so a type reached only through such a return type was dropped: with `include: ['AccountingRegister_Хозрасчетный']` on БП 3.0, `…_ExtDimensions` and `…_RecordsWithExtDimensions` were kept but `PointInTime`, the type of their `PointInTime` property, was not — the generated `complex-types.ts` referenced a type it never emitted and failed to compile, and the index held no schema for it, so `PointInTime.Date` was read by the date heuristic. The return types are now walked inside the closure's fixed point. Without `include` the generated types and the index are unchanged; only the `closure` debug section of `__metadata.json` (and the list `1c-odata generate` prints) now names such a type among the additions, with the property that pulled it.
