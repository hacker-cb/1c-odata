---
'@1c-odata/client': patch
---

**Small defects of 0.15 fixed.**

- **`pages()` / `stream()` refuse `pageSize: null`** ([#406](https://github.com/hacker-cb/1c-odata/issues/406)). It silently read pages of the default 100; now only a `pageSize` left out takes the default, and `null` — like any value that is not a positive integer — is an `InvalidArgumentError` (`argument` `'pages({ pageSize })'` / `'stream({ pageSize })'`) at the first `.next()`, before any request. Code passing `null` for "the default" should leave the option out.
- **A register method checks its call options first** ([#405](https://github.com/hacker-cb/1c-odata/issues/405)). `turnovers()`, `balanceAndTurnovers()`, `drCrTurnovers()` and `recordsWithExtDimensions()` read their arguments before `signal` / `timeout` / `retry` were checked, so options such as `null` could surface as an error of an argument's getter instead of the `InvalidArgumentError` naming `opts`. Every register method now checks them before anything else, as every other call does since 0.15, and reads each once.
- **`register()` reads `select` once** ([#403](https://github.com/hacker-cb/1c-odata/issues/403)). The names went to the URL and to the schema check by separate reads, so an entry given by a getter could send a name the check never saw; they are now copied once and both read that copy.
- **`writeStream()` with `expectVersion` writes where it checked** ([#404](https://github.com/hacker-cb/1c-odata/issues/404)). The PATCH's URL was built after the version check, by the schema current then: a refresh landing during the check that retyped a field of a composite key could aim the write at a key the check never read. It is now built before the check, from the same key and schema snapshot — as `patch()`, `put()` and `delete()` build theirs.
