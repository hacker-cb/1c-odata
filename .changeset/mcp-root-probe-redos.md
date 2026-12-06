---
"@1c-odata/mcp": patch
---

The service-root check (`verifyReachability`, and now every `add` / `set-credentials` check) no longer stalls on a reply opening with many XML comments and no service document: the pattern reading the reply's head tried every way of splitting the comments — 28 empty comments took 4.5 s, and the event loop of the server was held meanwhile. Each comment and declaration now ends at its own close, read in linear time.
