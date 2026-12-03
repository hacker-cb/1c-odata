---
'@1c-odata/client': minor
---

`NaN`, `Infinity` and `-Infinity` no longer reach 1С as `null`. `JSON.stringify` writes such a number as `null`, so a write carrying one — `0 / 0` or a division by zero in a computed amount — cleared the field without a word. Now:

- `validateEntity` reports it as a new issue kind, `{ kind: 'nonFinite', field, value }`, in a field of any type — a `Number` object holding one included. With `validateOnWrite`, a field the schema declares — a ValueStorage half aside, which `validateEntity` does not check — fails the write with `ValidationError` before any request. Code switching over `ValidationIssue['kind']` exhaustively gets a third case to handle.
- Anywhere else in what is sent — without `validateOnWrite` or a schema, in a field the schema does not declare, in a tabular part's row, in what a `toJSON` returns — `create()` / `patch()` / `put()` refuse the body with an `InvalidArgumentError` whose `argument` is the value's path (`Товары[1].Количество`), before any request, the read `expectVersion` makes among them. Before, the request went out with `null` in its place.
