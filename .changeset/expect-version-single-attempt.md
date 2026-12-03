---
'@1c-odata/client': minor
---

A write guarded by `expectVersion` is sent once, never retried (#319). `patch()` / `put()` / `delete()` / `writeStream()` (and `markForDeletion()` / `unmarkForDeletion()`) with `expectVersion` checked `DataVersion` once, before the write, and a retry policy that covers the method — `DEFAULT_RETRY_POLICY` covers `PATCH`, `PUT` and `DELETE` — then re-sent the same write after a `502` / `503` / `504` with no new check. Another client changing the record during the pause had its change overwritten: the lost update `expectVersion` exists to prevent. Checking the version again before a retry cannot fix it — if the error came back after the write had landed, the check would see our own new version and throw a false `ConcurrencyError`.

Now such a write makes one attempt, whatever `retry` policy the client or the call carries; the GET that reads the version still retries. Migration: a guarded write that used to be retried on a transient gateway status or a network failure now fails with that error (`HTTPError` with `status` 503…, `NetworkError`) — catch it, read the record afresh and write again with its new `DataVersion` if that is still right. Writes without `expectVersion` retry as before.
