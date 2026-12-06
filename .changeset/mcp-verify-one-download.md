---
"@1c-odata/mcp": minor
---

Checking a connection no longer downloads `$metadata` twice (#386). `add` / `add_connection` and `set-credentials` / `set_credentials` checked the credentials by downloading the base's whole `$metadata` (10–15 MB) and throwing it away; the connection's first read then downloaded it again. Now the check is a GET of the service root — the password checked against 1С, a wrong one refused with nothing downloaded — then the schema is loaded through the connections' own schema source into `<dataDir>/schemas`: the server's first read takes it from memory, or from the file a CLI `add` wrote. Where a schema of that base URL and login is already kept, nothing is downloaded — a new password keeps it. A cancelled `add_connection` / `set_credentials` still aborts the download it started.

`@1c-odata/mcp/internal`: `verifyConnectivity` takes a required `schemas: SchemaSource` — where the schema is loaded and kept — and an optional `fetch` for the download it starts; its `timeout` is now the service-root probe's. `verifyReachability` takes a `signal`. `ConnectionPool.downloadFetch(signal)` gives the pool's `fetch` ended by that signal.

```ts
// 0.14
await verifyConnectivity({ baseUrl, login, password })
// 0.15
await verifyConnectivity({ baseUrl, login, password, schemas: mySchemaSource })
```
