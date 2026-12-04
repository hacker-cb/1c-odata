---
'@1c-odata/client': minor
'@1c-odata/metadata': minor
'@1c-odata/cli': minor
---

A request timeout that is not a finite non-negative number is refused instead of silently meaning "no timeout" (#352). The transport starts its timer only for a positive number, so a `'30s'` or `'30000'` string, `null`, `NaN` or a negative value — from untyped code, a JSON or `.1c-odatarc` config (a non-numeric value arrives there as a string) — dropped the timeout altogether, and a request to a base that stopped answering hung for good. `null` in `fetchMetadataXml` / `fetchMetadataIndex`, and in a `fetchTimeout` handed to `runFetch` from code, was taken for the default instead. (In a config file a `null` the config layers drop as they merge — a top-level one, or one in a target another layer also declares — is still a key left unset, as before.)

Now an `InvalidArgumentError` naming the field is thrown, before any request, for anything but `undefined` or a finite non-negative number:

- `ODataV3Client` constructor — `ClientOptions.timeout` (`argument: 'opts.timeout'`); `createDynamicClient` checks its `client.timeout` before the `$metadata` download (`argument: 'client.timeout'`);
- every call — `RequestOptions.timeout` (`argument: 'timeout'`), checked where the request is made, so every read, write, `.raw()`, `readStream`/`writeStream`, register helper and function call;
- `fetchMetadataXml` / `fetchMetadataIndex` (so `createDynamicClient`) — `timeout` (`argument: 'timeout'`);
- `1c-odata` `loadConfig` and `runFetch` — `fetchTimeout`, config-level and per target (`argument: 'fetchTimeout'`, the message naming the target); `runGenerate`, which checks each target as `runFetch` does (`checkTarget`), refuses a bad per-target one too.

`0` still means no timeout. `Infinity` is refused too: it never meant "no timeout" — the timer capped it at `2³¹ − 1` ms (about 24.8 days) and a `TimeoutError` reported that — and `0` (or leaving the option out) is the one way to say none. A finite value above that limit is still capped at it, as before.

A per-call `timeout` or `retry` given as `undefined` (untyped code passing `{ timeout: opts.timeout }` on) now keeps the client's value; it used to override it, running the call with no timeout and no retries. `retry: false` still turns retries off for the call.

Migration: pass a number of milliseconds — `30_000`, not `'30s'`. For no timeout pass `0` (on the client, leaving `timeout` out does the same; `fetchMetadataXml` / `fetchMetadataIndex` and the CLI's `fetchTimeout` default to 120 000 ms when left out). `Infinity` was a cap of about 24.8 days: pass that many milliseconds (`2_147_483_647`) to keep it, or `0` for none. In a `.1c-odatarc` write the number bare (`fetchTimeout=30000`).
