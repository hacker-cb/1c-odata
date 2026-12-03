---
'@1c-odata/metadata': minor
---

The `$metadata` download retries a transient failure (#304). `fetchMetadataXml` made a single attempt, so a short outage of the base or a balancer's `503` failed `createDynamicClient`, `fetchMetadataIndex`, the MCP server's schema load and `1c-odata fetch` outright.

- `fetchMetadataXml`, `fetchMetadataIndex` and `createDynamicClient` take a new option, `retry?: RetryPolicy | false`. Default: the new export `DEFAULT_METADATA_RETRY_POLICY` — `DEFAULT_RETRY_POLICY` from `@1c-odata/client` without `504`: up to 3 retries on a `NetworkError` (connection refused or reset, DNS, TLS) or a `502` / `503`, with pauses of up to 200, 400 and 800 ms (full jitter). `retry: false` makes a single attempt, as before; `retry: DEFAULT_RETRY_POLICY` retries `504` too.
- Not retried, failing at once as before: a `TimeoutError`, a caller's abort, a non-EDMX body and every other status — `504` among them, a gateway that gave up waiting for a hung base. A `NetworkError` is retried however late it came: a connection reset after most of the body was read starts the download anew, so in the worst case it takes up to 4 × `timeout` (per attempt, 120 s by default). The `signal` ends a pause between attempts at once, and no further attempt starts.
- This differs from `ODataV3Client`, whose retries stay off until a policy is given, on purpose: the download is one idempotent GET at startup, and none of its callers configured retries. In `createDynamicClient` the top-level `retry` applies to the download only and `client.retry` to the returned client — neither inherits the other, so the client still makes no retries unless `client.retry` is set.

Also in `@1c-odata/metadata`:

- The EDMX root check of `fetchMetadataXml` no longer backtracks exponentially: a non-EDMX body of a few dozen XML comments blocked the event loop (26 comments ≈ 250 ms, 40 for hours) before it failed with `MetadataError`.
- `createDynamicClient` validates the connection (`serverTimezone` among it) before the download, as the MCP server does, so a typo fails at once instead of after a multi-MB `$metadata` download.

**Migration:** none. To keep the old single attempt, pass `retry: false`.
