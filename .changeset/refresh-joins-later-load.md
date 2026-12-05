---
'@1c-odata/client': patch
---

**An explicit `SchemaSource.refresh()` no longer answers with a load that started before it** ([#384](https://github.com/hacker-cb/1c-odata/issues/384)). `refresh(conn)` (`ifOlderThan` 0 or not given) joined any load from 1С under way with the same password — a background load past `ttl` or another call's `get` begun before the base changed, whose schema lacks what the change brought. It now joins only a load whose request left for 1С no earlier than the call — whoever started it, another explicit `refresh()` included; an older one is waited out and a new load starts. A refresh with `ifOlderThan` (the client's self-healing, `refreshWindow`) joins any load under way, as before.
