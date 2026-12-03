---
'@1c-odata/client': minor
'@1c-odata/metadata': minor
---

A service root with a query string or a fragment is refused (#309). Every request path — `/$metadata`, `/<EntitySet>`, `/$count` — is appended to `baseUrl` as a string, so `http://host/base/odata/standard.odata/?x=1` sent `…/standard.odata/?x=1/$metadata`: the request went elsewhere and failed with an unclear error. `validateConnection` (and so `1c-odata` `loadConfig` and the MCP server's connections) accepted such a root, and `parseConnectionUrl` kept the query in `baseUrl` (dropping a fragment silently).

Now `validateConnection`, the `ODataV3Client` constructor and `fetchMetadataXml` (so `fetchMetadataIndex` and `createDynamicClient`) throw an `InvalidArgumentError` (`argument`: `baseUrl` / `opts.baseUrl`) for a `baseUrl` with a `?` or `#` anywhere — an empty `?` or `#` included — and `parseConnectionUrl` does the same for its URL (`argument: 'url'`). The message carries no part of the URL. `normalizeBaseUrl` stays a plain trim.

Migration: drop the query and fragment from the service root — 1С's OData root (`http://host/<base>/odata/standard.odata`) takes neither. A root with a non-empty query never reached the right address; an empty `?` or a fragment, which `parseConnectionUrl` used to drop, is refused now too. A reserved character inside the credentials of a `parseConnectionUrl` URL is percent-encoded (`%3F` for `?`, `%23` for `#`). An MCP connection saved with such a root stops loading: remove it (`1c-odata-mcp remove <name>`) and add it again under its clean URL, with its password.

Also: `parseConnectionUrl` refuses credentials that are not valid percent-encoding (a bare `%`) with an `InvalidArgumentError` (`argument: 'url'`) — it threw a raw `URIError`.
