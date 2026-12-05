---
'@1c-odata/client': patch
---

**The reply of a write stays `written: true` when the call is aborted during the schema refresh it asked for** ([#370](https://github.com/hacker-cb/1c-odata/issues/370)). A `create()` / `patch()` / `put()` whose reply departed from the schema, aborted while the client refreshed it, threw the bare abort — a caller would repeat a write 1С had made. It is now the `ParseError` (a `SchemaMismatchError`, or a plain one for a value only of another form) with `written: true` and `entityKey`, the abort its `cause`; a read still fails with its abort, and STABILITY says so.

**A parse error quotes none of the credentials sent, numbers included** ([#364](https://github.com/hacker-cb/1c-odata/issues/364)): a number is quoted by the text it was sent as and scrubbed before it is cut — a number of another type than its field's, a numeric `odata.error` code, a refused `odata.count` — and the JSON parser's own error, which quotes the body, is no longer the `cause` of a reply read with credentials.
