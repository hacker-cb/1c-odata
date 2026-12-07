# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

TypeScript library for the 1С:Enterprise REST/OData V3 interface. Two-package pnpm + turbo monorepo:

| Package | Role |
|---|---|
| [`@1c-odata/client`](./packages/client/src) | Runtime — `createClient`, the schema source ([`src/schema/`](./packages/client/src/schema): EDMX parser, `buildMetadataIndex`, `SchemaSource` with its cache, fingerprint, `$metadata` download, entity-kind classification), `ODataV3Client`, query builder, filter DSL, value-storage, errors, register helpers. Deps: fast-xml-parser |
| [`@1c-odata/mcp`](./packages/mcp/src) | Local (stdio) MCP server — `1c-odata-mcp` bin: read-only schema + query tools for AI agents against any base via live `$metadata`, plus a connection-manager CLI (keychain-backed secrets). Adds a `/internal` seam. Deps: client + `@modelcontextprotocol/sdk` |

Server-side only. Pure ESM. Node ≥ 24.18.0, pnpm ≥ 10.

[README.md](./README.md) — public-facing intro, quickstart, network configuration, cross-platform setup (Cyrillic filenames).
[MIGRATION.md](./MIGRATION.md) — the migration guides, newest first (0.14 → 0.15, 0.13 → 0.14): every breaking change of each release, with examples.
[STABILITY.md](./STABILITY.md) — what is and isn't covered by semver. The **public API surface** is exactly what `package.json#exports` reaches minus `@internal` JSDoc tags. JSDoc on public symbols is the canonical reference.

## Big picture

**Schema-driven.** All schema-powered runtime features (DateTime/Int64 conversion, ValueStorage grouping, `validateOnWrite`, the key a checked read by pages orders and anchors by) read a `MetadataIndex`. Sources, identical behavior: a live `$metadata` through a `SchemaSource` (`createClient` / `defaultSchemaSource` — any base, zero generated files; cached in memory per root + user, TTL 24 h, joined loads, `refresh()` with an `ifOlderThan` window counted from the last attempt, optional `SchemaStore`), EDMX text (`buildMetadataIndex(xml)`), or a revived index (`parseMetadataIndex`). **The schema (1С EDMX) is the single source of truth**: `buildMetadataIndexFromModel` in `packages/client/src/schema/index-builder.ts` is the one code path producing the index; the index holds no `shape` — the client applies the connection's. There is no codegen (removed in 0.14): compile-time types are the caller's own (`query<T>()`, `ODataV3Client<F>`). `DataShape` lives in [`packages/client/src/connection.ts`](./packages/client/src/connection.ts) — a client setting, never part of the index. **The schema is required** (STABILITY.md): no client without an index, no type guessed from a value or a name; a set the index does not hold is refused before the request (`query/schema-check.ts` `requirePathSchema`). Tests build a small index with `packages/client/test/fixtures/schema.ts`.

**MCP surface (read-only).** `@1c-odata/mcp` wraps the client as a local (stdio) MCP server (`1c-odata-mcp` bin) — schema + query tools for AI agents against any base via live `$metadata`, plus a connection-manager CLI whose passwords go to the OS keychain, never argv. Its clients are `createClient` clients of one `SchemaSource` whose `SchemaStore` is a file store in the data dir (`schemas/`, `packages/mcp/src/schema-store.ts`), so a restart reads a schema from disk instead of downloading `$metadata`; `describe_entity` reads the index alone (keys from `EntitySchema.key`). The `@1c-odata/mcp/internal` seam (`ConnectionSource` + read-only tool registrators) exists so an alternate host can re-expose the same tool set.

**Three-tier API boundary** (enforced by `package.json#exports`):
- `@1c-odata/client` — stable surface (semver-protected per STABILITY.md)
- `@1c-odata/client/filter` — separate entrypoint for the filter DSL (`and`, `or`, `any`, `all`, `not`, `raw`)
- `@1c-odata/client/internal` — escape hatch consumed by `@1c-odata/mcp` (EDMX parser, `fetchMetadataXml`, classifier, …) and integration tests; MAY break in minor versions (safe: all packages are a changesets-`fixed` group and release in lock-step)
- `@1c-odata/mcp` mirrors this — a public `.` plus `@1c-odata/mcp/internal` (the `ConnectionSource` seam + read-only tool registrators) for alternate hosts and tests. All packages are one `fixed` group, so these `/internal` seams break safely in minors.

**Workspace deps via `workspace:*`.** `prepare` hook on `pnpm install` builds all packages' `dist/` automatically (topological order client → mcp) — running tests / typecheck on a fresh clone "just works" without an explicit build step. Don't manually run `pnpm build` unless investigating dist output.

## Commands

```bash
pnpm turbo build                       # workspace build (tsdown)
pnpm turbo typecheck                   # tsc --noEmit, all packages
pnpm turbo test:unit                   # vitest, fast, deterministic
pnpm turbo test:integration:offline    # parser, index and MCP schema tools against snapshots/*.xml
pnpm turbo test:integration:live       # gated on .env.local; skips cleanly without it
pnpm turbo test:integration:write      # gated on ONEC_TESTS_ALLOW_WRITES=true
pnpm turbo package:lint                # publint + arethetypeswrong

pnpm biome ci .                        # lint + format check (CI gate)
pnpm biome check --write .             # lint + format fix
pnpm snapshots:refresh                 # refresh snapshots/*.xml against live bases
pnpm changeset                         # add a release note (consumer-facing)
```

**Single test**: `pnpm -F @1c-odata/client vitest run test/unit/filter.test.ts` (or any path glob). `-F` is the pnpm filter for workspace packages; replace with `@1c-odata/mcp` as needed.

**Live/write tests** need `.env.local` at repo root with `ONEC_TRADE_V11_5_URL`, `ONEC_BP_V3_0_URL`, and optionally `ONEC_TESTS_ALLOW_WRITES=true` — see [`snapshots/README.md`](./snapshots/README.md) for the full env contract. Without `.env.local` they skip cleanly.

**Git hooks** (`simple-git-hooks` via `prepare`): `pre-commit` runs `pnpm lint-staged` (Biome `check --write` on staged files), `pre-push` runs `pnpm turbo typecheck --filter='./packages/*'`. Don't `--no-verify`.

## CI gates

[.github/workflows/ci.yml](./.github/workflows/ci.yml) runs Ubuntu + Windows matrices. Live/write/example jobs are owner-only via `repository_owner == 'hacker-cb'` gate + `head.repo.full_name` check (skips fork PRs while keeping owner-internal PRs covered). Required secrets feed `detect-secrets` upfront — missing secret fails loudly instead of silent-skipping.

**package-smoke** ([`.ci/package-smoke.sh`](./.ci/package-smoke.sh)) owns the published-artifact path: pack the workspace tarballs → install each into its own isolated scratch npm project → import every `exports` entrypoint + run the bin (`1c-odata-mcp`). Catches `files`/`bin`/`exports`/workspace-rewrite mistakes that `package:lint` (types + exports only) cannot. Secret-free, fork-safe.

## Conventions

- **Cyrillic identifiers everywhere.** 1С metadata uses Russian (`Catalog_Валюты`, `ФайлХранилище`, `Document_РеализацияТоваровУслуг`). `.gitattributes` forces `eol=lf` + `UTF-8 working-tree-encoding` for `.ts`.
- **Network config: process-wide by default, per client through `ClientOptions.fetch`.** Node env vars set TLS/proxy for the whole process (README "Network configuration"); a client given its own `fetch` (an undici dispatcher inside) gets its own TLS/proxy/mTLS. The transport reads `globalThis.fetch` at each request where no `fetch` is given, so MSW keeps intercepting in tests.
- **`serverTimezone` is required, no default.** Wrong timezone silently shifts DateTime parsing — library forces an explicit IANA choice via `validateConnection`.
- **No backwards-compat shims in v0.x.** Public API is unstable; every break gets a release note with migration — a changeset (`pnpm changeset`), which becomes the package's `CHANGELOG.md` entry. v1.0 will switch to strict semver.

## Reference

- [`docs/1c/markdown/`](./docs/1c/markdown) — vendor docs snapshot (Russian) for 1С OData V3
- [`snapshots/README.md`](./snapshots/README.md) — test-fixture EDMX bases, refresh workflow
- [`examples/dynamic/README.md`](./examples/dynamic/README.md) — runnable `createClient` consumer
- [`packages/mcp/README.md`](./packages/mcp/README.md) — local MCP server: tool catalogue, CLI, keychain-backed secrets
