---
'@1c-odata/client': patch
---

The requests an entity handle makes around a write carry the handle's `withHeader()` headers, as the write does (#331). The GET an `expectVersion` makes before `patch()` / `put()` / `delete()` / `writeStream()` went with the client's own headers only — under `.withHeader('Authorization', other)` the version was read with the client's credentials (a 401, or another user's view of the record) while the write went under the other ones; it now goes with the handle's headers, as they stood when the call was made. `writeStream()` dropped them from its PATCH: `.withHeader('1C_OData-DataLoadMode', 'true').writeStream(…)` wrote the storage outside the load mode; it now sends them.

The version read asks for `DataVersion` alone (`$select=DataVersion`) instead of the whole entity, its ValueStorage data included. So `expectVersion` is for objects with a `DataVersion` — catalogs, documents, …: on a type without one (a register record) 1С refuses that `$select` and the call fails with `HTTPError` 400 before the write, where it used to fail with a `ConcurrencyError` that no version could ever pass. A `DataVersion` that is not a string (`null`) counts as none: `ConcurrencyError.actualVersion` stays `undefined` instead of carrying `null` against its `string | undefined` type.
