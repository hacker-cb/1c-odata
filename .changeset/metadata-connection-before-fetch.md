---
'@1c-odata/metadata': patch
---

`fetchMetadataIndex` and `createDynamicClient` check the connection before the `$metadata` download (#333). They checked only the service root: a wrong or missing `serverTimezone` was refused by the `ODataV3Client` constructor after a 10+ MB download (up to `1 + maxRetries` attempts), and a connection without `auth` — or a `null` one from untyped code — failed with a raw `TypeError`.

Now both throw an `InvalidArgumentError` before any request, with the rules of `validateConnection` but one — a user of 1С with an empty password is still taken:

- a connection that is not an object — `Connection must be an object`;
- `baseUrl` — the service-root rules as before, and no credentials in it (`argument: 'baseUrl'`);
- `auth` missing (`argument: 'auth'`), `auth.username` not a non-empty string (`'auth.username'`), `auth.password` not a string (`'auth.password'`);
- in `createDynamicClient` only, `serverTimezone` missing or not an IANA time zone (`argument: 'serverTimezone'`) — the client it returns needs it. `fetchMetadataIndex` does not use the time zone and does not check it: a call without one, to cache the index, works as before.

Also: `fetchMetadataXml` refuses credentials inside `baseUrl` (`argument: 'baseUrl'`), as the README says — Node's `fetch` refused such a URL itself, and the `NetworkError` carried it whole in `request.url`.

Migration: a connection with credentials inside `baseUrl` never downloaded — `fetch` refuses such a URL; split them off with `parseConnectionUrl`. Code that passed an empty `username` (typed or not) now gets the `InvalidArgumentError` before the download: name the 1С user.
