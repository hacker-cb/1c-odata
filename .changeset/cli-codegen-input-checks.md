---
'@1c-odata/cli': patch
---

The input of a codegen run is checked on every path, not only in `loadConfig` (#346):

- **Target names are file names.** A target's name becomes `metadata/<name>.xml` and `generated/<name>/`, and was not checked: the targets `trade` and `archive/../trade` both wrote `metadata/trade.xml` — downloaded in parallel — and one of them was generated from the other base's metadata. Now a name is letters (Cyrillic too), digits, `_`, `.` and `-` only, with no `.` at either end, no `..`, and not a device name Windows reserves (`con`, `nul`, `com1`, …); two names that differ only in case or Unicode form — one file on macOS and Windows — are refused too.
- **`targets` is an object.** A JSON config with `targets: [{ connection }]` passed, and the index became the target's name: `metadata/0.xml`, which `-t <name>` never found.
- **`include` from code.** The `include` rule of `loadConfig` (#334) now holds for `runGenerate` and for `generate()` from `@1c-odata/cli/codegen`: `include: true` was taken for "no whitelist", and the whole base was generated. `runGenerate` checks it before the up-to-date check, so a bad `include` is no longer skipped as up to date. A single glob as a bare string still works, as a list of one.

- **`shape` keys besides the two modes.** `runGenerate` spread the whole `connection.shape` into the codegen options, so a `shape: { int64Mode: 'string', metadata: false }` — which `validateConnection` lets through, unknown keys being no error — overrode the `$metadata` XML read from the file. Only `int64Mode` and `dateMode` are taken now.

`loadConfig`, `runFetch` and `runGenerate` throw an `InvalidArgumentError` — `argument: 'targets'` naming the target for a name or a non-object `targets`, `argument: 'include'` prefixed with `Target "<name>":` for `include`; `generate()` throws it with `argument: 'include'`.

Migration: rename a target whose name holds `/`, `\`, a space or another character outside the set above (the `metadata/<name>.xml` file and the `generated/<name>/` directory follow the new name — move or re-fetch them); write `targets` as an object keyed by name.
