---
'@1c-odata/client': minor
'@1c-odata/metadata': minor
---

A service root with a query string or a fragment is refused (#309). Every request path — `/$metadata`, `/<EntitySet>`, `/$count` — is appended to `baseUrl` as a string, so `http://host/base/odata/standard.odata/?x=1` sent `…/standard.odata/?x=1/$metadata`: the request went elsewhere and failed with an unclear error. `validateConnection` (and so `1c-odata` `loadConfig` and the MCP server's connections) accepted such a root, and `parseConnectionUrl` kept the query in `baseUrl` (dropping a fragment silently).

Now `validateConnection`, the `ODataV3Client` constructor and `fetchMetadataXml` (so `fetchMetadataIndex` and `createDynamicClient`) throw an `InvalidArgumentError` (`argument`: `baseUrl` / `opts.baseUrl`) for a `baseUrl` with a `?` or `#` anywhere — an empty `?` or `#` included — and `parseConnectionUrl` does the same for its URL (`argument: 'url'`). The message carries no part of the URL. `normalizeBaseUrl` stays a plain trim.

Migration: drop the query and fragment from the service root — 1С's OData root (`http://host/<base>/odata/standard.odata`) takes neither, and a root with a query never reached the right address. A `?` or `#` inside the credentials of a `parseConnectionUrl` URL is percent-encoded: `%3F`, `%23`.
