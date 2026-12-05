---
'@1c-odata/client': minor
'@1c-odata/mcp': minor
---

**Every name of a request is checked against the schema; the client follows its schema source** ([#369](https://github.com/hacker-cb/1c-odata/issues/369), epic [#357](https://github.com/hacker-cb/1c-odata/issues/357)).

- **`UnknownSchemaNameError`** (a subclass of `InvalidArgumentError`). Before any request, the client checks each name of it against its current schema: the entity set or virtual table, every name of `$select` / `$orderby` / `$expand`, every field the filter DSL uses. A path goes through navigations, tabular parts, complex values and composite references (`Договор/Document_X/Номер`); a `$select` may name the presentation fields `$metadata` leaves out (`Presentation`, `<field>____Presentation`, `*____Presentation`). A name the schema does not hold fails the call — `get()`, `count()`, `stream()`, `raw()`, a register's virtual table (its `select` / `orderBy`), a write — and the request is not sent. The error carries `place` (`'entitySet' | '$select' | '$orderby' | '$expand' | 'filter'`), `path`, `segment`, `owner` (the type it was looked for in), `suggestions` (up to five similar names) and `schemaLoadedAt`; `argument` is the place, `received` the path. The schema is not refreshed for it. A field the base gained is known after `SchemaSource.refresh()`, a restart, or the schema's `ttl`. A `raw()` filter and a virtual table's parameters (`Condition`, …) are not checked. Before, such a name went to 1С and came back as a 400 that did not say where it was, or, in a filter, as an empty result. The path refusal #367 introduced (`InvalidArgumentError`, `argument: 'entitySet'`) is now this error with `place: 'entitySet'`; a path of another shape stays a plain `InvalidArgumentError`.
- **`client.schema`** — the snapshot the client reads by: `index`, `fingerprint`, `loadedAt`, `key`. A client of `createClient` reads its `SchemaSource`'s snapshot at each call: a `refresh()`, a load past `ttl`, another client's refresh reach it from its next call on. A call past `ttl` starts the source's background load itself, with the client's `fetch`. One call is built and its reply read by one snapshot; a filter built by an older snapshot whose field the new one types otherwise (`Edm.Guid` or not) is refused — build it again. `client.metadataIndex` is `client.schema.index`. A client given its index alone keeps it; its `loadedAt` is when it was made, its `key` the service root and the `Basic` user name.
- **`RequestHooks.schemaRefreshed(event: SchemaRefreshedEvent)`** — `{ key, previous, current, cause: 'source' | 'response', entitySet?, fields? }`, once per change and client. Unlike the other hooks it is not waited for, and what it throws or rejects with is dropped. `consoleHook` prints it.
- **`SchemaSource.ttl`** — the freshness the source applies.
- **`InvalidArgumentError.name`** is typed `string` (as `HTTPError.name`), so that a subclass can name itself.
- **MCP**: a name the agent passes to the data tools (`select`, `expand`, `orderBy`, the entity set) that the base's schema does not hold is refused before 1С, with similar names in the message, instead of 1С's 400.

**Migration**

- Code that caught 1С's 400 for an unknown field or set: catch `UnknownSchemaNameError` (or `InvalidArgumentError`) before the request instead.
- A filter on a field the base gained after the schema was loaded: `await schemaSource.refresh(conn)` (or `defaultSchemaSource.refresh(conn)`), then query — the client takes the new schema at its next call.
- Recording which schema a read ran under: `client.schema.fingerprint` (read after the call), or `hooks.schemaRefreshed`.
