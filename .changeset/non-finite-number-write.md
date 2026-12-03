---
'@1c-odata/client': minor
---

`NaN`, `Infinity` and `-Infinity` no longer reach 1С as `null`. `JSON.stringify` writes such a number as `null`, so a write carrying one — `0 / 0` or a division by zero in a computed amount — cleared the field without a word. Now:

- `validateEntity` reports it as a new issue kind, `{ kind: 'nonFinite', field, value }`, in a field of any type — so `validateOnWrite` throws `ValidationError` before the request. Code switching over `ValidationIssue['kind']` exhaustively gets a third case to handle.
- With or without `validateOnWrite`, and without a schema, the write path refuses a body holding one anywhere — a nested tabular-part field included — with an `InvalidArgumentError` naming the field (`argument`), before any request is sent. Before, the request went out with `null` in its place.
