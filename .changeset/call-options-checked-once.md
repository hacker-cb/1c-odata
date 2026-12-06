---
'@1c-odata/client': patch
---

A call's options (`signal`, `timeout`, `retry`) are read and checked once, at the entry of every call that takes them — `query().get()` / `count()` / `raw()` / `stream()` / `pages()`, an entity's `create()` / `get()` / `patch()` / `put()` / `delete()` / `markForDeletion()` / `unmarkForDeletion()` / `readStream()` / `writeStream()`, and every `register()` virtual-table read — and every path under the call takes them checked ([#388](https://github.com/hacker-cb/1c-odata/issues/388)). Each is read by name, so an accessor of a class's prototype is never dropped, and an invalid one is an `InvalidArgumentError` naming it before any request, on every path alike.

- **A `retry` policy that is no `RetryPolicy`** fails `.raw()` and `readStream()` too (they make a single attempt and used to ignore it).
- **`expectVersion` that is no string** is an `InvalidArgumentError` before the version check is sent (it used to reach 1С and fail on its reply).
- **Options that are no object** — `null`, a string — are an `InvalidArgumentError` (`argument: 'opts'`), not a platform `TypeError`; an option — or a `retry` policy's field — whose getter throws is an `InvalidArgumentError` naming it, its error the `cause`. `pages()` / `stream()` read their `pageSize` and `consistency` once too.
- **Fields beside `signal`, `timeout` and `retry`** in a call's options no longer reach the transport (a call's `hooks`, which untyped code could pass and which overrode the client's): the client's `hooks` and `fetch` are its own.
