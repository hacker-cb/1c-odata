---
'@1c-odata/client': minor
---

Codegen is removed ([#358](https://github.com/hacker-cb/1c-odata/issues/358), epic [#357](https://github.com/hacker-cb/1c-odata/issues/357)). The schema is read from the base's own `$metadata` at runtime; there are no generated files and no second model of the schema to keep in step with the live one.

- **`@1c-odata/cli` is no longer released.** The `1c-odata fetch` / `1c-odata generate` binaries, `defineCodegenConfig`, `runFetch` / `runGenerate` / `loadConfig` and `@1c-odata/cli/codegen` (`generate`) are gone; 0.13 is the last version of the package, which will be deprecated on npm. The `examples/basic` codegen example is removed; [`examples/dynamic`](https://github.com/hacker-cb/1c-odata/tree/master/examples/dynamic) is the example now.
- **`loadMetadataIndex` is removed** — it read the codegen-emitted `__metadata.json`. `parseMetadataIndex` stays: it validates an index revived from any store.
- The `filter` option of the index build is removed — it narrowed the index to a dependency closure for codegen's `include`; the index is always built from the whole EDMX. `buildMetadataIndex` refuses one still passed (`InvalidArgumentError`, `argument: 'filter'`) rather than ignore it. Removed with it, as only the codegen used them: `computeClosure` (and its `ClosureResult` / `ClosureAddition` types), `linkTabularParts`, `groupFunctionImportsByEntitySet`, `KIND_TO_FOLDER`.

**Migration**

- A client built by the generated `createClient(clientOptionsFromConnection(conn))`: build it from the live schema with the library's own —

  ```ts
  import { createClient } from '@1c-odata/client'

  const client = await createClient(conn) // the schema from $metadata, kept in memory by the process
  ```

  DateTime / Int64 / ValueStorage handling and `validateOnWrite` work as with the generated `__metadata.json` — the same index build produced both. To start from a stored schema instead of downloading it, give a `SchemaSource` a `SchemaStore` and pass it: `createClient(conn, { schemaSource })` (see the `SchemaSource` note of this release).
- `loadMetadataIndex('generated/<target>/__metadata.json')`: replace with `(await defaultSchemaSource.get(conn)).index`, or with `parseMetadataIndex(JSON.parse(await readFile(path, 'utf8')), path)` for an index you keep on disk yourself. Mind the errors: `loadMetadataIndex` wrapped a missing file (`ENOENT` in `cause`) and broken JSON in a `MetadataError`; there `readFile` throws its own error and `JSON.parse` a `SyntaxError`, and only a malformed index is a `MetadataError` — a `catch` that refetches a broken cache on `MetadataError` must catch those two as well. For EDMX you hold (a test fixture), `buildMetadataIndex(xml)`.
- The generated entity, enum and `Functions` types: declare the row types you use yourself and pass them to `query<T>()` / `entity<T>()` — the filter DSL checks field names against them as before; a `Functions` interface of your own goes to `createClient<F>()` / `ODataV3Client<F>`. Without one, `UntypedEntity` gives the 1С system fields. The member names of an enum are in `client.metadataIndex?.enums?.[<Name>]?.members` — absent where the base declares no such enum.
- `1c-odata.config.ts` and the `generated/` directory can be deleted, and `@1c-odata/cli` removed from your dev dependencies.
- `computeClosure`, `linkTabularParts`, `groupFunctionImportsByEntitySet`, `KIND_TO_FOLDER`: no replacement — they served the codegen's file layout. Each was a small pure function over the parsed EDMX model; code that relied on one can copy it from the 0.13 source (`packages/metadata/src/analysis/`, `parser/classifier.ts`).
