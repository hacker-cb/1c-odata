---
'@1c-odata/client': minor
'@1c-odata/metadata': minor
---

Codegen is removed ([#358](https://github.com/hacker-cb/1c-odata/issues/358), epic [#357](https://github.com/hacker-cb/1c-odata/issues/357)). The schema is read from the base's own `$metadata` at runtime; there are no generated files and no second model of the schema to keep in step with the live one.

- **`@1c-odata/cli` is no longer released.** The `1c-odata fetch` / `1c-odata generate` binaries, `defineCodegenConfig`, `runFetch` / `runGenerate` / `loadConfig` and `@1c-odata/cli/codegen` (`generate`) are gone; 0.13 is the last version of the package, which will be deprecated on npm. The `examples/basic` codegen example is removed; [`examples/dynamic`](https://github.com/hacker-cb/1c-odata/tree/master/examples/dynamic) is the example now.
- **`loadMetadataIndex` is removed from `@1c-odata/client`** — it read the codegen-emitted `__metadata.json`. `parseMetadataIndex` stays: it validates an index revived from any cache.
- **`@1c-odata/metadata`**: the `filter` option of `buildMetadataIndex`, `fetchMetadataIndex` and `createDynamicClient` is removed — it narrowed the index to a dependency closure for codegen's `include`; the index is always built from the whole EDMX. Removed with it: `computeClosure` (and its `ClosureResult` / `ClosureAddition` types), `linkTabularParts`, `groupFunctionImportsByEntitySet` and `KIND_TO_FOLDER`, which only the codegen used. `classifyEntity`, `tailName`, `KIND_ORDER`, `Kind` and `detectValueStorage` stay.

**Migration**

- A client built by the generated `createClient(clientOptionsFromConnection(conn))`: build it from the live schema instead —

  ```ts
  import { createDynamicClient } from '@1c-odata/metadata'

  const client = await createDynamicClient(conn) // downloads $metadata, builds the index
  ```

  DateTime / Int64 / ValueStorage handling and `validateOnWrite` work as with the generated `__metadata.json` — the same `buildMetadataIndex` produced both. To skip the download on every start, cache the index: `JSON.stringify(await fetchMetadataIndex(conn))` into your store, then `new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex: parseMetadataIndex(JSON.parse(cached)) })`.
- `loadMetadataIndex('generated/<target>/__metadata.json')`: replace with `fetchMetadataIndex(conn)` (`@1c-odata/metadata`), or with `parseMetadataIndex(JSON.parse(await readFile(path, 'utf8')), path)` for an index you keep on disk yourself. For EDMX you hold (a test fixture), `buildMetadataIndex(parseEdmx(xml))`.
- The generated entity, enum and `Functions` types: declare the row types you use yourself and pass them to `query<T>()` / `entity<T>()` — the filter DSL checks field names against them as before; a `Functions` interface of your own goes to `ODataV3Client<F>` / `createDynamicClient<F>()`. Without one, `UntypedEntity` gives the 1С system fields. The member names of an enum are in `client.metadataIndex.enums[<Name>].members`.
- `1c-odata.config.ts` and the `generated/` directory can be deleted, and `@1c-odata/cli` removed from your dev dependencies.
- `buildMetadataIndex(model, { filter })` / `fetchMetadataIndex(conn, { filter })`: drop `filter` — the full index (about 1 MB of JSON for a full base) is what the client reads.
