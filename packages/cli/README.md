# @1c-odata/cli

Two binaries for [`@1c-odata/client`](https://www.npmjs.com/package/@1c-odata/client):

- `1c-odata fetch` — downloads `$metadata` (EDMX) from a 1С:Enterprise OData V3 endpoint and saves it locally.
- `1c-odata generate` — generates TypeScript types from the saved EDMX (per-target output under `generated/<target>/`).

Codegen library is also exposed at [`@1c-odata/cli/codegen`](https://github.com/hacker-cb/1c-odata/tree/master/packages/cli/src/codegen) for programmatic use.

Pure ESM. Node ≥ 24.18.0.

> ⚠️ **v0.x — pre-release.** API is unstable; see [STABILITY.md](https://github.com/hacker-cb/1c-odata/blob/master/STABILITY.md).

## Install

```bash
pnpm add -D @1c-odata/cli @1c-odata/client
```

## Quick start

`1c-odata.config.ts`:

```ts
import { parseConnectionUrl } from '@1c-odata/client'
import { defineCodegenConfig } from '@1c-odata/cli'

const url = process.env.ONEC_URL
if (!url) throw new Error('Set ONEC_URL (format: http://user:pwd@host/path)')

export default defineCodegenConfig({
  targets: {
    trade: {
      connection: {
        ...parseConnectionUrl(url),
        serverTimezone: 'Europe/Moscow',
      },
      include: ['Catalog_*', 'Document_*'],
    },
  },
})
```

Fetch + generate:

```bash
export ONEC_URL=http://u:p@1c.example.com/odata/standard.odata
pnpm 1c-odata fetch
pnpm 1c-odata generate
```

`loadConfig` auto-sources `.env` then `.env.local` (relative to cwd) before evaluating `1c-odata.config.ts`, so `process.env.ONEC_URL` resolves at config-eval time without a manual `export` — and a `NODE_ENV` set there selects the config's `$production` / `$env.<name>` layer. A variable already set in the environment wins over both files; `.env.local` wins over `.env`.

## Commands & flags

Both commands default to **all** targets; pass `-t` to pick one. A `--config` path that does not exist fails with `Config file not found: <path>` — it never falls back to the targets of a `.1c-odatarc`.

| Command | Flags |
|---|---|
| `1c-odata fetch` | `-t, --target <name>`, `--config <path>` |
| `1c-odata generate` | `-t, --target <name>`, `--config <path>`, `-f, --force` (regenerate even when inputs are unchanged), `--metadata-only` (emit only `__metadata.json`; skips TS generation — existing `.ts` files are left untouched) |

## Config options

`defineCodegenConfig` accepts, alongside `targets`:

| Option | Default | Purpose |
|---|---|---|
| `metadataDir` | `./metadata` | where `<target>.xml` snapshots are written / read |
| `generatedDir` | `./generated` | where generated TS lands (`<target>/<kind>/<Name>.ts`) |
| `fetchTimeout` | `120_000` | `1c-odata fetch` timeout in ms, per attempt (per-target override available); `0` = none, anything but a finite non-negative number is refused |
| `fetchRetry` | `DEFAULT_METADATA_RETRY_POLICY` | retry policy of the `$metadata` download (per-target override available); `false` — a single attempt |

By default `1c-odata fetch` retries a network failure or a `502` / `503` up to 3 times (`DEFAULT_METADATA_RETRY_POLICY` from `@1c-odata/metadata`). `fetchTimeout` bounds each attempt, so a stand answering `503` slowly can hold a target for up to 4 × `fetchTimeout`, plus the pauses between attempts (up to 1.4 s in all). To bound a CI run, set `fetchRetry: false`, or a policy of your own — `{ ...DEFAULT_METADATA_RETRY_POLICY, maxRetries: 1 }` (importing it from the config file takes `@1c-odata/metadata` as a direct dependency of your project). A policy with an invalid field fails `loadConfig` with an `InvalidArgumentError` naming it.

Each target is `{ connection, include?, fetchTimeout?, fetchRetry? }` — `include` is a glob whitelist of entity-type names (`Catalog_*`), and the dependency closure auto-expands. `include` is a list of non-empty strings with no whitespace at their ends (a single such string is taken as a list of one) — anything else (`include: true`) fails `loadConfig` with an `InvalidArgumentError` naming the target; in a `.1c-odatarc` a list is written one glob per line, `targets.trade.include[]=Catalog_*`. The same rule holds for `runGenerate` and for `generate()` from `@1c-odata/cli/codegen` called from code.

A target's name is a file name — `metadata/<name>.xml`, `generated/<name>/` — so it is letters (Cyrillic too), digits, `_`, `.` and `-`, with no `.` at either end, no `..`, and not a device name Windows reserves (`con`, `nul`, `com1`, …); two names may not differ only in case. `targets` is an object, not an array. `loadConfig`, `runFetch` and `runGenerate` refuse anything else with an `InvalidArgumentError` (`argument: 'targets'`) naming the target.

The config is loaded with [c12](https://github.com/unjs/c12), so it may be layered: `$production` / `$development` / `$env: { <name>: … }` applied under `NODE_ENV`, `extends: ['./base.config.ts']`, a `.1c-odatarc`. Objects merge key by key; a list — `include`, `fetchRetry.retryableStatuses` — is taken whole from the layer above, never concatenated with the one below, and `[]` empties it (an empty `include` is no whitelist: the whole base). Two exceptions are c12's own: two `extends` lists are joined, every layer they name loaded (a single path over another replaces it); and `$<name>` with `$env.<name>` for the same environment are combined shallowly — a top-level key set in both, `fetchRetry` say, is taken whole from `$env.<name>`.

```ts
import { defineCodegenConfig } from '@1c-odata/cli'
import { parseConnectionUrl } from '@1c-odata/client'

const trade = { ...parseConnectionUrl(process.env.ONEC_URL ?? ''), serverTimezone: 'Europe/Moscow' }

export default defineCodegenConfig({
  targets: { trade: { connection: trade, include: ['Catalog_*', 'Document_*'] } },
  // NODE_ENV=production: only the catalogs, the connection kept from above
  $production: { targets: { trade: { include: ['Catalog_*'] } } },
})
```

## Programmatic use

`runFetch` / `runGenerate` / `loadConfig` are exported from `@1c-odata/cli` (and `generate` from `@1c-odata/cli/codegen`) for scripting the pipeline without the bin.

See [the repo README](https://github.com/hacker-cb/1c-odata#readme) for project-wide setup and [`examples/basic`](https://github.com/hacker-cb/1c-odata/tree/master/examples/basic) for a runnable consumer.

## License

[MIT](./LICENSE)
