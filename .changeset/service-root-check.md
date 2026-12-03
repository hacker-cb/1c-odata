---
'@1c-odata/client': minor
'@1c-odata/metadata': minor
'@1c-odata/mcp': minor
---

A service root is checked whole before anything is sent to it (#320). After #309 only a query string or a fragment was refused; the rest surfaced late and unclear:

- whitespace at an end of `baseUrl` passed, and every request went to `…/standard.odata%20/$metadata` — a 404;
- an `ftp:` or `file:` root passed, failing only at the first request as a `NetworkError`;
- `fetchMetadataXml({ baseUrl: undefined })` from untyped code — and so `fetchMetadataIndex` / `createDynamicClient` with a connection lacking `baseUrl` — threw a bare `TypeError`;
- `createDynamicClient(conn, { client: { retry } })` checked `client.retry` only after the `$metadata` download (up to `1 + maxRetries` attempts), naming it `opts.retry`;
- the MCP server stripped credentials from a URL by rebuilding it, dropping a fragment or an empty `?`: `http://u:p@host/…/standard.odata#x` was saved, the same root without `u:p@` refused.

Now `validateConnection` (so `1c-odata` `loadConfig` and the MCP server's connections), the `ODataV3Client` constructor and `fetchMetadataXml` throw an `InvalidArgumentError` naming the field (`baseUrl` / `opts.baseUrl`) for a root that is not a non-empty string, is not an `http:` / `https:` URL, has whitespace or a control character at either end, or carries `?` or `#`. The message carries no part of the URL. The constructor now also refuses a `baseUrl` that is no URL at all (it failed at the first request).

Where whitespace at the ends is an error and where it is not:
- an error in `validateConnection`, the `ODataV3Client` constructor and `fetchMetadataXml` — they use the string as written;
- not in `parseConnectionUrl`, for what the URL parser drops there — spaces, tabs, newlines, other C0 controls: `baseUrl` is rebuilt from the parsed parts, so `parseConnectionUrl(readFileSync(…, 'utf8'))` with a trailing newline works as before. A no-break space or a BOM at an end, which the parser keeps and percent-encodes into the path, is refused there too. Its other checks are the same as above: an `ftp:` URL is refused (`argument: 'url'`);
- not in the MCP server: `1c-odata-mcp add` and `add_connection` trim the URL they are given, as before, and a hand-written `config.json` base URL is now trimmed on load too.

`createDynamicClient` checks `client.retry` — named `client.retry…` — before the download, and `fetchMetadataIndex` the root before the auth. The MCP server strips only the userinfo now, keeping a query or fragment as written, so such a root is refused with credentials or without. `normalizeBaseUrl` stays a plain trim of trailing slashes.

Migration: fix a root these checks refuse — drop the whitespace, use `http:` / `https:`. An MCP connection whose hand-written `config.json` base URL carries credentials and a query or fragment stops loading: delete the query or fragment from that URL in `config.json`, and where the connection then reports no password, set it again (`1c-odata-mcp set-credentials <name>`). `@1c-odata/client/internal`'s `assertBareBaseUrl` is replaced by `assertServiceRoot(url, argument, { edgeWhitespace?, hint? })`.
