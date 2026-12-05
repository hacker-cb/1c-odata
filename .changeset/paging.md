---
'@1c-odata/client': minor
'@1c-odata/mcp': minor
---

**Reading by pages: `stream()` to the empty page, `pages()`, `consistency: 'checked'`** ([#376](https://github.com/hacker-cb/1c-odata/issues/376), epic [#357](https://github.com/hacker-cb/1c-odata/issues/357)) — decision 5 of the epic.

- **`stream()` ends on an empty page only.** A page shorter than `pageSize` no longer ends the read — 1С may return one mid-set, and the rest was lost without a word; the read takes one request more, for the empty page. The next page's `$skip` is the last one's plus the rows it brought. `.top(N)` still caps the read with no request past the N-th row. A query with `withCount()` is refused before any request (`InvalidArgumentError`, `argument: 'withCount'`): by the 1С documentation `$inlinecount` makes 1С ignore `$skip` / `$top`, and a read by pages returns no count. The query is read as it stood at the first `.next()`.
- **`pages(opts?: PageOptions): AsyncGenerator<T[]>`** — the same read, an array per request, never an empty one. `stream()` is `pages()` flattened. `PageOptions` (new, exported) = `RequestOptions` + `pageSize` + `consistency`.
- **`consistency: 'checked'`** — read the set whole, or fail. 1С pages only by offset (keyset by `Ref_Key` answers 500), and an offset read of a set written meanwhile skips or repeats rows. Checked, the read is ordered by the rows' key (`EntitySchema.key`, #375) — the client sets `$orderby` where the query has none; an `orderBy()` of its own must name every key field, and so must a `select()`; takes the set's `$count` (its `$filter` alone) before the first page and after the last; drops a row whose key the page before carried; and throws **`ConsistencyError`** (new: `entitySet`, `counted`, `countedAfter`, `distinct`, `duplicates`, `expected`) where the counts differ or the rows handed out are not `min(top, counted − skip)` — after the last page, or at once when more were handed out. A path whose rows have no key — a register's virtual table, a tabular part — is an `InvalidArgumentError` before any request. The check is the counts' and the page boundary's: a removal before the cursor balanced by a write past it passes unseen, as does a row an `orderBy()` led by another field carries more than a page on. Cost: two `$count` requests, and 1С sorts the set for every page (about 2.3–2.7 s a page on a 30 000-record `_RecordType`, whatever the page's size — take a large `pageSize`).
- **`.raw()` on a status with no body** ([#365](https://github.com/hacker-cb/1c-odata/issues/365)) — 101, 103, 204, 205, 304 — returns the `Response` instead of a platform `TypeError`.
- **`register(…)` with `count: true`** and a `signal` that is no `AbortSignal` ([#356](https://github.com/hacker-cb/1c-odata/issues/356)) is an `InvalidArgumentError` (`argument: 'signal'`), as every other call's, not a platform `TypeError`.

**Migration**

- A `stream()` over a set whose last page is short makes one request more. Code that relied on a short page ending the read early — a server answering pages past the end with the same rows — must cap the read with `.top()`.
- `withCount()` on a query read by `stream()` / `pages()` is refused — drop it; take the number of rows from `count()`. `.raw()` on a 204 / 205 / 304 now returns the `Response`.
