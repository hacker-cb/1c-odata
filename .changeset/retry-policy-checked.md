---
'@1c-odata/client': minor
---

A retry policy is checked before any request is made under it (#308). `requestWithRetry` stopped on `attempt >= maxRetries`, so `maxRetries: NaN` (or a field lost from an untyped spread) never stopped retrying a persistent `503` or network failure — the process hung in an endless loop of requests to 1С — and `retry: true` from plain JS failed the first retryable error with a `TypeError`.

Now `ClientOptions.retry` is checked by the `ODataV3Client` constructor, and every policy — `RequestOptions.retry` per call, the `retry` of the `$metadata` download (`fetchMetadataXml`, `fetchMetadataIndex`, `createDynamicClient`) — before the first attempt. Anything but `false` or a whole `RetryPolicy` is an `InvalidArgumentError` whose `argument` names the field (`opts.retry.maxRetries`, `retry.jitter`…): `maxRetries` must be a non-negative integer; `initialDelayMs`, `maxDelayMs`, `backoffMultiplier` finite and non-negative; `retryableStatuses` an array of integers; `retryableMethods` an array of `GET` / `PUT` / `DELETE` / `PATCH` / `POST` (upper case — `'get'` never matched a request and is refused now); `jitter` `'full'` or `'none'`. `retry: true` is refused with a pointer to `DEFAULT_RETRY_POLICY`.

Migration: a policy that passed before but breaks one of these rules now throws — fix the field the error names, or spread `DEFAULT_RETRY_POLICY` (`{ ...DEFAULT_RETRY_POLICY, maxRetries: 5 }`).
