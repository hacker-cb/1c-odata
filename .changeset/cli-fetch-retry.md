---
'@1c-odata/cli': minor
---

`1c-odata fetch` takes a `fetchRetry` option, config-level and per target, like `fetchTimeout` (#310). Since #304 the `$metadata` download retries a network failure or a `502` / `503` up to 3 times (`DEFAULT_METADATA_RETRY_POLICY`), and `fetchTimeout` bounds each attempt — a stand answering `503` slowly held a target for up to 4 × `fetchTimeout`, with no way back to one attempt. `fetchRetry: false` makes a single attempt; a `RetryPolicy` replaces the default (`{ ...DEFAULT_METADATA_RETRY_POLICY, maxRetries: 1 }`); a per-target value, `false` included, beats the config-level one; `fetchTimeout` still bounds each attempt. `loadConfig` checks it and names the target and the field of an invalid one.
