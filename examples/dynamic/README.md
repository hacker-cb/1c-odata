# dynamic — the example

Connects to a 1С base with its live schema: `createClient` loads it — `$metadata` downloaded on the first call, the runtime `MetadataIndex` built and kept by the process-wide `defaultSchemaSource` — and returns a fully schema-aware client. No config file, no generated files.

Demos (read-only):

- `schema.ts` — runtime schema introspection: entity-set counts per 1С kind, straight from the fetched index
- `currencies.ts` — untyped query with the same fluent API (`query<UntypedEntity>`, `orderBy`, `top`)
- `dates.ts` — `Edm.DateTime` fields arrive as `OneCDateTime`: the base's own clock, no zone — `.date` / `.time`, `.toDate()` the instant by `serverTimezone`, its JSON the wire text
- `items-pages.ts` — the filter DSL over a row type of your own, and `pages()` in pages of 5 with `consistency: 'checked'` (the read ordered by the key, counted before and after, every page anchored on the last row read)

## Run

```bash
export ONEC_EXAMPLE_DYNAMIC_URL=http://user:password@host/base/odata/standard.odata
pnpm --filter dynamic-example demo
```

(Or put the variable into `examples/dynamic/.env.local`.) Percent-encode reserved characters in credentials — see [`examples/README.md`](../README.md).

First run takes a few seconds: `$metadata` is 10+ MB on real bases. A process keeps the schema in memory (24 h by default); to keep it across restarts, give a `SchemaSource` a store — see "Schema sources" in the [root README](../../README.md#schema-sources).
