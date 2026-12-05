---
'@1c-odata/client': minor
'@1c-odata/mcp': minor
---

**The schema is required** ([#367](https://github.com/hacker-cb/1c-odata/issues/367), epic [#357](https://github.com/hacker-cb/1c-odata/issues/357)). There is no client without a schema, and no type is guessed from what a value or a name looks like — anywhere.

- **`metadataIndex` is required.** `new ODataV3Client({ … })` without it throws `InvalidArgumentError` (`argument: 'opts.metadataIndex'`). `clientOptionsFromConnection(conn)` returns the options without it — add the index. The schema-less contract is gone: no date-time recognized by its look on read, no `Date` converted by value on write, no `*_Key` name taken for a GUID in the filter DSL, no `nometadata` fallback without an index.
- **A path the schema does not hold is refused before any request.** A read or a write of an entity set or virtual table (`<Set>/<Function>(…)`) the index does not hold — `query()`, `entity()`, `document()`, `register()`, `client.functions` — is an `InvalidArgumentError` (`argument: 'entitySet'`) and sends nothing; so is `filter()` on such a query. The index is the client's current one; the check never refreshes it.
- **Every value is read by its declared type, at every depth.** A tabular part's rows, a complex value, an expanded navigation and a composite reference's `<P>_Expanded` are read with their own type's schema. Where that schema is not found — `<P>_Type` missing or empty beside an entity under `<P>_Expanded`, `StandardODATA.Undefined`, a type the index does not hold — or a value's JSON form does not fit its declared type (an object in an `Edm.*` field, no array in a collection, an array in an array), the read is a `ParseError` naming the field's path (`value[3].Товары[0].Цена`) and the type sought, never a value handed over unread. A `Collection(Edm.*)` (`TypeDescription.Types`) is read item by item by its item type. A field the schema does not declare stays as the reply sent it, unconverted.
- **Every field of a write body must be in the schema.** A name the base does not have, an expanded navigation, a `<P>_Expanded`, a protocol annotation (`odata.*`, `…@…`) — at any depth, tabular rows and complex values included — is an `InvalidArgumentError` whose `argument` is the field's path, before any request; none is dropped without a word. So is a value whose form does not fit its declared type. A row read with `$expand` must have its expanded entities removed before it is written back.
- **The filter types a field by the schema alone** — by name or at the end of a path (`'Контрагент/Ref_Key'`, through navigations, tabular parts and composite references): a string compared with an `Edm.Guid` field is written `guid'…'`; one compared with an `Edm.String` named `*_Key` is a quoted string.
- **`shape` is the client's, not the index's.** `MetadataIndex.shape` is removed; `ODataV3ClientOptions.shape` / `Connection.shape` decide `int64Mode` / `dateMode` (`DEFAULT_SHAPE` without one). `buildMetadataIndex(xml, { shape })` is refused (`InvalidArgumentError`, `argument: 'shape'`), as `filter` is; `BuildMetadataIndexOptions` is removed. `INDEX_FORMAT_VERSION` is 2: a stored schema of an older version reads as a miss and is loaded again, and every fingerprint changes.
- **`parseMetadataIndex` is stricter.** An index carrying `shape` (one 0.13 stored) is a `MetadataError` — rebuild it. So is a reference leading nowhere — a property typed `<ns>.T` / `Collection(<ns>.T)`, a navigation's target or a virtual table's row type the index holds no schema for — and a `maxLength` that is not a non-negative integer (a damaged stored index no longer blocks writes under `validateOnWrite`). `buildMetadataIndex` refuses an EDMX that would make a dangling reference.
- **MCP**: the connection's `shape` goes to its client; the index holds none.

**Migration**

- A client built without a schema: `const client = await createClient(conn)` — the schema from `$metadata`, kept in memory. For tests without a live base: `new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex: buildMetadataIndex(edmxFragment) })` — the fragment declaring the sets and fields the test touches.
- `new ODataV3Client(clientOptionsFromConnection(conn))` → `new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex })`.
- `buildMetadataIndex(xml, { shape })` → `buildMetadataIndex(xml)`, and the shape to the client: `new ODataV3Client({ …, metadataIndex, shape })` or `Connection.shape`.
- An index you stored with 0.13: build it again (`buildMetadataIndex`, a `SchemaSource`) — `parseMetadataIndex` refuses it.
- A `*_Key` field the schema does not type `Edm.Guid`, compared with a GUID: wrap the value in `guid('…')`.
- Writing back a row read with `$expand`: drop the expanded navigations and `<P>_Expanded` keys from it first.
- Code catching a date-like string outside the schema as `Date`: the field is read as the reply sent it now.
