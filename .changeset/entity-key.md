---
'@1c-odata/client': minor
'@1c-odata/mcp': minor
---

**The index carries each EntityType's key — `EntitySchema.key`** ([#375](https://github.com/hacker-cb/1c-odata/issues/375), epic [#357](https://github.com/hacker-cb/1c-odata/issues/357)).

- `EntitySchema.key?: readonly string[]` — the `<Key><PropertyRef>` names of an EntityType, in the EDMX's order, as 1С declares them: a catalog's or a document's `['Ref_Key']`, its tabular part's set's `['Ref_Key', 'LineNumber']`, a register's record set's `['Recorder', 'Recorder_Type']` (`['Recorder_Key']` where one document type records it), an accumulation register's record type's (`<Reg>_RecordType`) `['Recorder', 'LineNumber', 'Recorder_Type']`, an information register's records' their period and dimensions. A ComplexType — a tabular part's row, a virtual table's row — has none. `buildMetadataIndex` leaves out a key naming a property the schema does not hold (or one twice); 1С declares none such.
- `parseMetadataIndex` checks it: a non-empty list of distinct names, each a property of its schema — otherwise a `MetadataError` with the path of the offending entry.
- `INDEX_FORMAT_VERSION` is 4: a stored schema of an older version reads as a miss, and every fingerprint changes.
- **`ParseError.entityKey` of a `create()` reply is read by the schema's key**: a `Ref_Key` key as the GUID string (as before); any other as an object of its fields, each read as a read of the entity reads it (by the client's zone and shape, numbers checked against the text 1С sent) — a register's record set gets `{ Recorder, Recorder_Type }`, an `Edm.DateTime` key field a `OneCDateTime`, an `Edm.Int64` one per `int64Mode` — the form `entity(set, key)` takes back. A reply missing a key field, or carrying one of another kind, names no key (never one in part); nor does a key quoting the credentials the request sent.

**Migration**

- A stored index (`SchemaStore`, a cached `JSON.stringify` of an index) built by an earlier 0.14 pre-release is a miss and is loaded anew. An index revived with `parseMetadataIndex` from a JSON of your own, built before `key` existed, still loads but names no `entityKey` for `create()` — rebuild it (`buildMetadataIndex`, a `SchemaSource`). A hand-built `MetadataIndex` with a `key` must name the schema's own properties.
- Code reading `err.entityKey` after a failed `create()` on a set keyed by other than `Ref_Key` now gets the key object instead of `undefined`.
