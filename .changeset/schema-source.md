---
'@1c-odata/client': minor
---

`@1c-odata/metadata` is merged into `@1c-odata/client`, and the schema comes from a source with a cache: `SchemaSource` and `createClient` ([#359](https://github.com/hacker-cb/1c-odata/issues/359), epic [#357](https://github.com/hacker-cb/1c-odata/issues/357)). The packages are now `@1c-odata/client` and `@1c-odata/mcp`; `@1c-odata/metadata` is no longer released (0.13 is its last version, to be deprecated on npm), and the client depends on `fast-xml-parser`.

**`createClient(conn, opts?)`** — a client with its base's schema: the schema from a `SchemaSource` (by default `defaultSchemaSource`, one per process), then an `ODataV3Client` with it. Its options are the client's — `timeout`, `retry`, `hooks`, `signal`, `fetch`, `validateOnWrite` — and `schemaSource`; `fetch` serves the schema's download too, where this call starts one. The connection, `timeout`, `retry`, `signal` and `fetch` are checked before the schema is fetched; an aborted `signal` starts nothing. `createDynamicClient`'s `client` and `filter` options are refused (`InvalidArgumentError`) rather than ignored.

**`SchemaSource`** keeps each base's schema in memory, keyed by the service root — the address `$metadata` is requested at, as the URL parser reads it: scheme and host case, the default port, the path's encoding normalized, credentials, query, fragment and a trailing `/` dropped — and the user name. 1С is not shown to serve one `$metadata` for every user, so two users never share a schema. The password is no part of the key: a load runs with the password of the call that started it, a call with another password neither joins it nor gets its error, and a schema in memory is handed out without asking 1С — the client's first request checks the password.

- **One load at a time:** every caller wanting a base's schema while it loads waits for that one download. A caller's `signal` ends its own wait; the download is shared and goes on (for the others and the cache). **No call waits for a refresh:** a schema is an immutable snapshot (`Schema`: `key`, `index`, `fingerprint`, `loadedAt`), replaced when the new one is ready; only the first load of a base is waited for.
- **Freshness by age** — 1С sends `$metadata` without `ETag` / `Last-Modified` / `Cache-Control`: past `ttl` (default 24 h; `Infinity` allowed) `get` answers with the schema in memory at once and loads a new one in the background, not sooner than `refreshWindow` (default 60 s) after the last attempt ended; a failed background load leaves the old schema.
- **`refresh(conn, { ifOlderThan? })`** loads again — joining a load under way — and by default always goes to 1С. With `ifOlderThan`, it loads only where the last attempt, failed or not, ended at least that long ago; within it the schema in memory comes back with no request, or, where that attempt failed, its error is thrown again.
- **`SchemaStore`** — `get(key)` / `set(key, value)` of JSON text over a file, a database, a cache: read on a base's first load and when the schema in memory is stale, written after each load from 1С. A value of another format version, another key, older than `ttl` or failing validation is a miss; a store's failure never fails a load. `onEvent` hears `loaded`, `load-failed` and `store-error`.
- **`schema.fingerprint`** — SHA-256 of the index's canonical JSON, whole (`index`) and per entity set (`sets`), the index format version included: record which schema a read ran under. Fingerprints compare within one index format version.
- `peek(conn)` (memory only) and `delete(conn)`; `defaultSchemaSource` holds every base's schema until `delete()`. The index of a schema is frozen: every client of it reads the same one.
- The `$metadata` download takes `fetch` from the source's options, or from the `get` / `refresh` / `createClient` call that starts it. A body that is no EDMX is quoted in its `MetadataError` with the request's own credentials scrubbed.
- The index is built with the default data shape; the connection's `shape` goes to the client, which applies it over the index's, as before.
- The `$metadata` download takes `timeout` (default 120 000 ms) and `retry` (default `DEFAULT_METADATA_RETRY_POLICY`) from the source's options. A store's `get` / `set` taking over 10 s counts as failed.

**`buildMetadataIndex(edmxXml, opts?)`** now takes EDMX text — a small fragment for tests without a live base — and refuses anything else (`InvalidArgumentError`, `argument: 'edmxXml'`).

**Public API is minimal:** from `@1c-odata/client` — `createClient`, `SchemaSource` and its types, `defaultSchemaSource`, `buildMetadataIndex`, `DEFAULT_METADATA_RETRY_POLICY`. Moved to `@1c-odata/client/internal` (not semver-stable): `parseEdmx` and the `Edmx*` types, the build from a parsed model (`buildMetadataIndexFromModel`), `fetchMetadataXml`, `fetchMetadataIndex`, `classifyEntity` / `tailName` / `KIND_ORDER` / `Kind`, `detectValueStorage`, `schemaKey`, `schemaFingerprint`.

**Migration**

- Imports: `@1c-odata/metadata` → `@1c-odata/client`; drop the dependency.
- `createDynamicClient(conn, { timeout, retry, signal, validateOnWrite, client: { timeout, retry, hooks, signal } })` → `createClient(conn, { timeout, retry, hooks, signal, validateOnWrite })` with the client's own options at the top level. **Mind the top-level `timeout` / `retry`:** `createDynamicClient` gave them to the `$metadata` download, `createClient` gives them to the client's requests; the download's move to the source: `createClient(conn, { schemaSource: new SchemaSource({ timeout, retry }) })`. The `signal` no longer cancels the download itself — it is shared — only this call's wait for it. A second `createClient` of the same base and user no longer downloads `$metadata` again.
- `fetchMetadataIndex(conn)` → `(await defaultSchemaSource.get(conn)).index` (or a source of your own). The index now carries the default `shape`; pass the connection's to the client (`clientOptionsFromConnection(conn)` does).
- A cache of the index kept by hand (`fetchMetadataIndex` + `JSON.stringify` / `parseMetadataIndex`) → a `SchemaStore` over the same storage: `new SchemaSource({ store: { get: (k) => cache.get(k), set: (k, v) => cache.set(k, v) } })`.
- `buildMetadataIndex(parseEdmx(xml))` → `buildMetadataIndex(xml)`.
- `parseEdmx`, `fetchMetadataXml`, the classifier and the `Edmx*` types: from `@1c-odata/client/internal`, knowing it may break in a minor release.

MCP (`@1c-odata/mcp`): no change in behaviour; it now depends on `@1c-odata/client` alone.
