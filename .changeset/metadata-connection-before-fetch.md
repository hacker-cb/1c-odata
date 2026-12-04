---
'@1c-odata/metadata': patch
---

`fetchMetadataIndex` and `createDynamicClient` check the whole connection before the `$metadata` download (#333). They checked only the service root: a wrong or missing `serverTimezone` was refused by the `ODataV3Client` constructor after a 10+ MB download (up to `1 + maxRetries` attempts), and a connection without `auth` — or a `null` one from untyped code — failed with a raw `TypeError`.

Now both throw an `InvalidArgumentError` before any request, with the rules of `validateConnection` but one — a user of 1С with an empty password is still taken:

- a connection that is not an object — `Connection must be an object`;
- `baseUrl` — the service-root rules as before, and no credentials in it (`argument: 'baseUrl'`);
- `auth` missing (`argument: 'auth'`), `auth.username` not a non-empty string (`'auth.username'`), `auth.password` not a string (`'auth.password'`);
- `serverTimezone` missing or not an IANA time zone (`argument: 'serverTimezone'`).

Migration: a connection typed as `Connection` already meets these. Untyped code that called `fetchMetadataIndex` without `serverTimezone`, with an empty `username` or with credentials inside `baseUrl` now gets the `InvalidArgumentError` — pass the time zone, and `auth` separately (`parseConnectionUrl` splits a URL with credentials).
