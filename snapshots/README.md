# Snapshots

EDMX metadata snapshots for verified test fixtures. Parsed offline by the client's schema integration tests (`packages/client/test/integration/schema/`: EDMX parser, index, read format over the built index), and by the MCP schema tools' offline tests (`packages/mcp/test/integration/schema-tools.test.ts`).

| File | Fixture | Configuration | Size | EntityType | ComplexType | EnumType | NavProperty | FunctionImport | Updated |
|---|---|---|---|---|---|---|---|---|---|
| `trade_v11.5.xml` | `trade_v11.5` | УТ 11.5 | 15 MB | 3841 | 1530 | 953 | 8547 | 2329 | 2026-05-05 |
| `bp_v3.0.xml` | `bp_v3.0` | БП 3.0 | 14 MB | 3697 | 1549 | 873 | 5553 | 2457 | 2026-05-05 |

Counts above are verified against the committed XML.

## Refreshing

When a test fixture's 1С publication composition changes (`УстановитьСоставСтандартногоИнтерфейсаOData`), refresh the snapshot via `scripts/refresh-snapshots.ts` (wrapped as `pnpm snapshots:refresh`).

```bash
# all fixtures
pnpm snapshots:refresh

# one fixture
pnpm snapshots:refresh -- --connection trade_v11.5   # script's own fixture selector

# review and commit
git diff -- snapshots/
git add snapshots/<fixture_id>.xml
git commit -m "snapshots: refresh <fixture_id>"
```

> **Note:** `refresh-snapshots.ts` has its own `--connection <fixture_id>` flag to pick a fixture — the *script's* selector.

The script reads creds from `.env.local` at repo root (auto-sourced; gitignored) or from current shell. Required per fixture: a single env var `ONEC_<PREFIX>_URL` containing the full URL with userinfo (`http://user:password@host/path`), where `<PREFIX>` is `TRADE_V11_5` or `BP_V3_0`. If credentials contain any reserved (`@`, `:`, `/`, `?`, `#`, `[`, `]`, ` `, `+`) or non-ASCII characters, percent-encode them via `encodeURIComponent` before placing them into the URL. It processes fixtures one at a time: for each it validates the env var, fetches `$metadata` to a temp file, sanity-checks the response is XML (1С on auth issues can return an HTML error page with HTTP 200), and atomically replaces the snapshot only on success — a partial fetch never overrides a known-good file.

The diff in PR will show what changed — useful for tracking schema drift over time.

## Running integration tests locally

Live and write tests run against real 1С bases. Drop credentials into a repo-root `.env.local`:

```text
ONEC_TESTS_ALLOW_WRITES=true
ONEC_TRADE_V11_5_URL=http://user:pass@host/path/odata/standard.odata
ONEC_BP_V3_0_URL=http://user:pass@host/path/odata/standard.odata
HTTP_PROXY=http://proxy.example.com:8080   # only if behind a corporate proxy
HTTPS_PROXY=http://proxy.example.com:8080  # mirror for HTTPS fixture URLs
```

The test setup installs an undici `ProxyAgent` directly from `HTTP_PROXY` / `HTTPS_PROXY` — no `NODE_USE_ENV_PROXY` needed (that flag governs Node's native `fetch` in the app runtime; see the root README "Network configuration").

Then `pnpm test` exercises every gate (unit + offline + live + write + e2e). Without `.env.local`, the live and write categories are silently skipped — setting any single `ONEC_<ID>_URL` activates only that fixture; missing URLs skip cleanly.

Live and write tests read by the base's **live** `$metadata`, not by its snapshot: a field the stand gained since the snapshot was taken is in their schema, so a change to the stand no longer turns them red until the snapshots are refreshed (#392). The snapshots stay the offline tests' input. Each run downloads the schema **once a base** (`liveSchema` in `packages/client/test/integration/helpers.ts`): `test:integration:live` and `test:integration:write` — two runs, two downloads — run their files one after another in one worker (`vitest run --no-isolate --no-file-parallelism`), so every file of the run shares that one download; the shared stand gives way under a stream of ~15 MB requests. A download that failed is kept for the run: the base's other tests fail at once without asking the stand again. A plain `vitest run` of the package (`pnpm -F @1c-odata/client test`) isolates its files and downloads once a live or write file — run the two scripts instead when `.env.local` is set.

`.env.local` is git-ignored. Values never leave the developer machine and are not part of the published package.
