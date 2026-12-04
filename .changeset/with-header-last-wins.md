---
'@1c-odata/client': patch
---

The last `withHeader()` call on a handle wins whatever the case of the header's name, as its JSDoc says. After `.withHeader('Authorization', a).withHeader('authorization', b).withHeader('Authorization', c)` the request went with `b`: the third call overwrote the first entry in place, and the case-insensitive merge kept the entry met last — the second. It now goes with `c`, on `client.entity(set)` and `client.entity(set, key)` alike.
