---
'@1c-odata/metadata': minor
---

The `$metadata` download retries a transient failure (#304). `fetchMetadataXml` made a single attempt, so a short outage of the base or a balancer's `503` failed `createDynamicClient`, `fetchMetadataIndex`, the MCP server's schema load and `1c-odata fetch` outright.

- `fetchMetadataXml`, `fetchMetadataIndex` and `createDynamicClient` take a new option, `retry?: RetryPolicy | false`. Default: `DEFAULT_RETRY_POLICY` from `@1c-odata/client` — up to 3 retries on a `NetworkError` (connection refused / reset) or a `502` / `503` / `504`, 200 ms → 5 s apart with full jitter. `false` makes a single attempt, as before.
- Only a fast failure is repeated: a `TimeoutError`, a caller's abort, a non-EDMX body and every other status (`401`, `500`, …) fail at once, as before — so `timeout` (per attempt, 120 s by default) is never multiplied on a hung base. The `signal` ends a pause between attempts at once, and no further attempt starts.
- This differs from `ODataV3Client`, whose retries stay off until a policy is given, on purpose: the download is one idempotent GET at startup, and none of its callers configured retries. In `createDynamicClient` the top-level `retry` applies to the download only and `client.retry` to the returned client — neither inherits the other, so the client still makes no retries unless `client.retry` is set.

**Migration:** none. To keep the old single attempt, pass `retry: false`.
