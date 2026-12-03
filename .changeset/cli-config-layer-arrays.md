---
'@1c-odata/cli': patch
---

Config layers replace a list instead of concatenating it (#321). `loadConfig` merged the layers of `1c-odata.config.ts` — `$production` / `$env.<name>` under `NODE_ENV`, `extends`, the rc file — with c12's default, which joins arrays: a base `fetchRetry.retryableStatuses: [503]` under a `$production` of `[502]` gave `[502, 503]`, a `targets.<name>.include` from an environment layer widened the base list instead of replacing it, and `[]` removed nothing. Now objects still merge key by key, and a list is taken whole from the highest layer that sets it — `[]` empties it. The top-level `extends` lists are still joined, so a `$production` with an `extends` of its own loads the base config's layers too.

Also: `1c-odata fetch` names the failing target on every error. It left the `fetch failed for target "<name>":` prefix off where the message held `"<name>"` anywhere — the quoted body of a response included, so a target named `status` failing with a 503 `application/problem+json` that carried `"status"` gave an error with no target in it. Whether the prefix is there is now recorded, not searched for in the message.
