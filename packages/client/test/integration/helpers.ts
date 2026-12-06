import {
  type Connection,
  type CreateClientOptions,
  createClient,
  NetworkError,
  type ODataV3Client,
  parseConnectionUrl,
  type Schema,
  SchemaSource,
  TimeoutError,
} from '@1c-odata/client'

export interface FixtureConfig {
  id: string
  baseUrl: string
  username: string
  password: string
}

export interface FixtureProfile {
  id: string
  smoke: { catalogName: string; countDocument: string }
  crud?: { catalogName: string; descField: string }
  /**
   * ValueStorage write coverage: `field` of a record of `catalogName` the test
   * owns — found by its `Description` marker, or created once under the first
   * record of `owner.catalogName` (its `owner.field`) and kept (#335).
   */
  valueStorage?: { catalogName: string; field: string; owner: { catalogName: string; field: string } }
  /**
   * Register virtual-table coverage, confirmed by EDMX inspection of
   * `snapshots/<id>.xml`:
   *   - `balanceSet` — AccumulationRegister WITH balances (Balance + Turnovers + BalanceAndTurnovers)
   *   - `turnoverSet` — AccumulationRegister turnovers-only (Turnovers, no Balance)
   *   - `infoSet` — InformationRegister whose slice FIs bind to the bare set (SliceFirst / SliceLast)
   *   - `accountingSet` — AccountingRegister (DrCrTurnovers / RecordsWithExtDimensions / ExtDimensions)
   */
  register?: { balanceSet: string; turnoverSet?: string; infoSet?: string; accountingSet?: string }
}

/**
 * Authoritative registry of known test fixtures and the capabilities each base
 * supports. Capability availability is confirmed by direct EDMX inspection of
 * `snapshots/<fixture>.xml`. To onboard a new base: add an `ONEC_<ID>_URL`
 * secret and one entry here.
 */
export const FIXTURE_PROFILES: Record<string, FixtureProfile> = {
  'trade_v11.5': {
    id: 'trade_v11.5',
    smoke: { catalogName: 'Catalog_Валюты', countDocument: 'Document_РеализацияТоваровУслуг' },
    crud: { catalogName: 'Catalog_ВидыКонтактнойИнформации', descField: 'Description' },
    valueStorage: {
      catalogName: 'Catalog_Файлы',
      field: 'ФайлХранилище',
      owner: { catalogName: 'Catalog_ПапкиФайлов', field: 'ВладелецФайла' },
    },
    register: {
      balanceSet: 'AccumulationRegister_ДенежныеСредстваНаличные',
      turnoverSet: 'AccumulationRegister_ВыручкаИСебестоимостьПродаж',
      infoSet: 'InformationRegister_КурсыВалют',
    },
  },
  'bp_v3.0': {
    id: 'bp_v3.0',
    smoke: { catalogName: 'Catalog_Валюты', countDocument: 'Document_РеализацияТоваровУслуг' },
    crud: { catalogName: 'Catalog_ВидыКонтактнойИнформации', descField: 'Description' },
    valueStorage: {
      catalogName: 'Catalog_Файлы',
      field: 'ФайлХранилище',
      owner: { catalogName: 'Catalog_ПапкиФайлов', field: 'ВладелецФайла' },
    },
    register: {
      balanceSet: 'AccumulationRegister_ВзаиморасчетыСДепонентами',
      turnoverSet: 'AccumulationRegister_ВозвратыТоваров',
      infoSet: 'InformationRegister_КурсыВалют',
      accountingSet: 'AccountingRegister_Хозрасчетный',
    },
  },
}

/**
 * Active fixtures = registry entries whose `ONEC_<ID>_URL` env var is present
 * and parses cleanly. The env var name derives from the fixture id by
 * replacing `.` with `_` and uppercasing. A set URL that does not parse is
 * skipped with a warning locally, and throws in CI (`CI=true`): skipped there,
 * it left test-live / test-write green without that base (#335).
 */
export function activeFixtures(): Array<{ fixture: FixtureConfig; profile: FixtureProfile }> {
  const out: Array<{ fixture: FixtureConfig; profile: FixtureProfile }> = []
  for (const profile of Object.values(FIXTURE_PROFILES)) {
    const upper = profile.id.replace(/\./g, '_').toUpperCase()
    const fullUrl = process.env[`ONEC_${upper}_URL`]
    if (!fullUrl) continue
    try {
      const { baseUrl, auth } = parseConnectionUrl(fullUrl)
      out.push({
        fixture: { id: profile.id, baseUrl, username: auth.username, password: auth.password },
        profile,
      })
    } catch (err) {
      // Locally, skip a fixture whose URL is malformed or missing userinfo,
      // but log so a typo in `.env.local` (e.g. credentials forgotten) is
      // visible. The message carries no part of the URL.
      const msg = err instanceof Error ? err.message : String(err)
      if (process.env.CI === 'true') {
        throw new Error(`[helpers] fixture ${profile.id}: ONEC_${upper}_URL is set but does not parse — ${msg}`)
      }
      console.warn(`[helpers] skipping fixture ${profile.id}: ${msg}`)
    }
  }
  return out
}

/** True when writes are explicitly allowed and at least one fixture is active. */
export function writesAllowed(): boolean {
  return process.env.ONEC_TESTS_ALLOW_WRITES === 'true' && activeFixtures().length > 0
}

/** Distinctive prefix for write test data — easy to identify and clean up. */
export function testPrefix(): string {
  return `TEST_CLAUDE_${Date.now()}_`
}

/** The server time zone of every fixture base. */
const SERVER_TIMEZONE = 'Europe/Moscow'

/** The {@link Connection} of a fixture base. */
export function connectionOf(fixture: FixtureConfig): Connection {
  return {
    baseUrl: fixture.baseUrl,
    auth: { username: fixture.username, password: fixture.password },
    serverTimezone: SERVER_TIMEZONE,
  }
}

// At times the 1С stand stops answering: a GET of `$metadata` (~15 MB, 4–14 s in CI) breaks off with `read
// ETIMEDOUT` after about 73 s, on both bases at once, with no defect in the code (#298: test-live / test-write on
// #288, #291, #297 — run 46284157594 among them; each time a rerun passed). So each download attempt carries a
// client timeout — the library's default, 120 s: through CI's proxy a download that went through has taken 78 s
// (2026-12-05), and a shorter one cut slow but live downloads short and started them again, each attempt the stand's
// whole ~15 MB once more (#395: test-write, run 47680435728, three 30 s attempts on each base) — and no retries of its
// own (`retry: false`: a broken-off read retried inside one attempt would eat its budget), and `liveSchema` tries
// again — on a `TimeoutError` or a `NetworkError` alone (a stalled, broken-off or reset read), so an HTTP error page
// shows at once — after a pause: three attempts 20 s apart, 400 s at most a base.
const DOWNLOAD = { timeout: 120_000, retry: false } as const
const ATTEMPTS = 3
const PAUSE_MS = 20_000

/**
 * How long a hook or test that may be the first to ask for a base's schema waits (ms): every attempt of
 * {@link liveSchema} and the pauses between them, with room to spare.
 */
export const LIVE_SCHEMA_TIMEOUT = 420_000

/**
 * The live tests' one schema source: every base's schema as its live `$metadata` gives it (#392). A field the stand
 * gained since `snapshots/<id>.xml` is in it, so it never reads as one outside the schema.
 *
 * **One download a base a run.** The live and write runs go with `--no-isolate --no-file-parallelism`
 * (`test:integration:live` / `:write`): their files run one after another in one worker, sharing this module, so
 * the first test of a base downloads its `$metadata` and every later one — in any file — takes it from memory. The
 * shared stand gives way under a stream of requests, and ~15 MB a file would be one. `ttl: Infinity` — no
 * background reload within a run; a reply departing from the schema still refreshes it once (the client's own
 * self-healing, #370), as for any client of a source.
 */
export const liveSchemas = new SchemaSource({ ...DOWNLOAD, ttl: Number.POSITIVE_INFINITY })

/** Each base's load, kept failed or not: a base whose download failed fails its other tests at once, without asking 1С again. */
const liveLoads = new Map<string, Promise<Schema>>()

/** The fixture base's schema from its live `$metadata` — downloaded once a run (see {@link liveSchemas}). */
export function liveSchema(fixture: FixtureConfig): Promise<Schema> {
  let load = liveLoads.get(fixture.id)
  if (load === undefined) {
    load = loadWithRetry(connectionOf(fixture))
    liveLoads.set(fixture.id, load)
  }
  return load
}

async function loadWithRetry(conn: Connection): Promise<Schema> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await liveSchemas.get(conn)
    } catch (err) {
      if (attempt >= ATTEMPTS || !(err instanceof TimeoutError || err instanceof NetworkError)) throw err
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
    }
  }
}

/**
 * Single point of client construction for live and write tests: `createClient` on {@link liveSchemas}, the base's
 * schema loaded first by {@link liveSchema} — call it where a hook or test allows {@link LIVE_SCHEMA_TIMEOUT}.
 * Per-client `proxy` is gone from the production API; integration tests route through `HTTP_PROXY` via
 * `test/setup.ts`'s `setGlobalDispatcher`, which is test-only and not part of the published bundle.
 */
export async function liveClient(
  fixture: FixtureConfig,
  opts: Omit<CreateClientOptions, 'schemaSource'> = {},
): Promise<ODataV3Client> {
  await liveSchema(fixture)
  return createClient(connectionOf(fixture), { ...opts, schemaSource: liveSchemas })
}
