---
"@1c-odata/mcp": minor
---

Checking a connection no longer downloads `$metadata` twice (#386). `add` / `add_connection` and `set-credentials` / `set_credentials` checked the credentials by downloading the base's whole `$metadata` (10–15 MB) and throwing it away; the connection's first read then downloaded it again. Now the check is a GET of the service root — the password checked against 1С, a wrong one refused with nothing downloaded — then the schema is loaded through the connections' own schema source into `<dataDir>/schemas`: the server's first read takes it from memory, or from the file a CLI `add` wrote. Where a schema of that base URL and login is already kept, nothing is downloaded — a new password keeps it. A cancelled `add_connection` / `set_credentials` still aborts the download it started.

`@1c-odata/mcp/internal`: `verifyConnectivity` takes a required `schemas` — a `SchemaSource` the schema is loaded into and kept by, or a `SchemaLoader` (`ConnectionPool.loadSchema(conn, signal)`, which downloads through the pool's `fetch` and releases the schema with the pool's own) — and an optional `fetch` for the probe and for a download it starts through a `SchemaSource`. Given that `fetch`, its `signal` ends such a download too; without one it ends the wait, and the download goes on for the source. The probe goes by `fetch`, else `globalThis.fetch` — not by the source's transport. Its `timeout` is now the service-root probe's, per attempt (default 120 s), and the probe retries a 502 / 503 as the download does. `verifyReachability` takes `signal`, `fetch` and `retry`.

```ts
// 0.14
await verifyConnectivity({ baseUrl, login, password })
// 0.15
await verifyConnectivity({ baseUrl, login, password, schemas: mySchemaSource })
```
