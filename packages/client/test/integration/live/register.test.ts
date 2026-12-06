import type { ODataV3Client } from '@1c-odata/client'
import { beforeAll, describe, expect, it } from 'vitest'
import { activeFixtures, LIVE_SCHEMA_TIMEOUT, liveClient } from '../helpers.js'

// Read-only live coverage for register virtual-table function imports across
// Accumulation / Information / Accounting registers. A wrong parameter name or
// URL form makes 1С reject the request (HTTP 501 «Параметр … не поддерживается»
// for bad params, HTTP 400 «лишние сегменты» for a wrong binding), which the
// client surfaces as a thrown ODataError — so each call *resolving to an array*
// IS the assertion here.
//
// MSW unit tests cannot catch this class of bug: they only echo whatever URL the
// client builds, so they pass even when the live server would reject it. This is
// exactly how the StartDate/EndDate→501 and @odata.bind bugs shipped green.
//
// `{ top }` bounds the result — big registers (e.g. AccountingRegister) return
// enormous collections; this keeps the call fast and the test honest.
//
// The period is one closed past month, not a span of years: `top` caps the rows
// returned, not the work — 1С builds the whole virtual table over the period
// first. Over 2020–2035 `turnovers` / `drCrTurnovers` took 3–8 s and at times
// passed 30 s on CI (#238); over a month they take well under a second. The
// URL shape under test (StartPeriod / EndPeriod, a point Period) is the same.
// April 2026: every call that returned rows over 2020–2035 still returns rows
// here (the one movement of bp's AccumulationRegister_ВозвратыТоваров falls
// in it). Bounds in the server's time (`connectionOf`: Europe/Moscow).
const from = new Date('2026-04-01T00:00:00+03:00')
const to = new Date('2026-04-30T23:59:59+03:00')
const TOP = { top: 50 }

// The turnover virtual tables read the movement tables, and at times 1С stalls
// on them past 30 s — on both bases at once, the cheap calls in the same window
// unaffected, whatever the period (#238: run 45841318847, April 2026 already).
// Each call in those tests carries a client timeout (20 s; they answer in about
// a second), and vitest retries the test — on that TimeoutError alone, so any
// other failure still shows at once — after a pause: a stalled attempt fails
// fast and the next one starts afresh. Stalls have outlasted 70 s (run
// 45845392446), so the retries span about 2.5 minutes. The test timeout applies
// to each attempt: room for the two calls of one.
const STALL = { ...TOP, timeout: 20_000 }

// The turnovers-only register's period, per base. УТ's `ВыручкаИСебестоимостьПродаж` holds the store's every sale:
// over a month its `Turnovers` outlasted the 20 s timeout on every attempt — on CI and locally, `master` and a PR alike
// (December 2026) — while over one day it answers in under half a second (measured, GET only: 2026-04-07, 12 rows,
// 89–352 ms; the month timed out at 25 s). The test checks the call's form, not 1С's speed: a day with movements is
// enough. БП's `ВозвратыТоваров` keeps the month — its one movement falls in it, answered in about 100 ms.
const TURNOVERS_ONLY_PERIOD: Record<string, { from: Date; to: Date }> = {
  'trade_v11.5': { from: new Date('2026-04-07T00:00:00+03:00'), to: new Date('2026-04-07T23:59:59+03:00') },
}
const STALL_TEST = {
  timeout: 60_000,
  retry: { count: 3, delay: 20_000, condition: /^Request timed out after \d+ms$/ },
}

for (const { fixture, profile } of activeFixtures()) {
  const reg = profile.register
  if (!reg) continue

  describe(`live register virtual tables: ${fixture.id}`, () => {
    let client: ODataV3Client
    beforeAll(async () => {
      client = await liveClient(fixture)
    }, LIVE_SCHEMA_TIMEOUT)

    // ── AccumulationRegister ──────────────────────────────────────────────
    it(`balance({ Period }) on ${reg.balanceSet} resolves to an array (point Period)`, async () => {
      const rows = await client.register(reg.balanceSet).balance({ Period: to }, TOP)
      expect(Array.isArray(rows)).toBe(true)
    }, 30_000)

    it(`turnovers({ Period: { from, to } }) on ${reg.balanceSet} resolves (StartPeriod/EndPeriod)`, async () => {
      const rows = await client.register(reg.balanceSet).turnovers({ Period: { from, to } }, TOP)
      expect(Array.isArray(rows)).toBe(true)
    }, 30_000)

    it(`balanceAndTurnovers({ Period: { from, to } }) on ${reg.balanceSet} resolves`, async () => {
      const rows = await client.register(reg.balanceSet).balanceAndTurnovers({ Period: { from, to } }, TOP)
      expect(Array.isArray(rows)).toBe(true)
    }, 30_000)

    if (reg.turnoverSet) {
      const turnoverSet = reg.turnoverSet
      const period = TURNOVERS_ONLY_PERIOD[fixture.id] ?? { from, to }
      it(
        `turnovers({ Period: { from, to } }) on a turnovers-only register (${turnoverSet}) resolves`,
        STALL_TEST,
        async () => {
          const rows = await client.register(turnoverSet).turnovers({ Period: period }, STALL)
          expect(Array.isArray(rows)).toBe(true)
        },
      )
    }

    // ── InformationRegister ───────────────────────────────────────────────
    if (reg.infoSet) {
      const infoSet = reg.infoSet
      it(`sliceLast({ Period }) on ${infoSet} resolves to an array`, async () => {
        const rows = await client.register(infoSet).sliceLast({ Period: to }, TOP)
        expect(Array.isArray(rows)).toBe(true)
      }, 30_000)

      it(`sliceFirst({ Period }) on ${infoSet} resolves to an array`, async () => {
        const rows = await client.register(infoSet).sliceFirst({ Period: to }, TOP)
        expect(Array.isArray(rows)).toBe(true)
      }, 30_000)
    }

    // ── AccountingRegister ────────────────────────────────────────────────
    if (reg.accountingSet) {
      const acc = reg.accountingSet
      it(`drCrTurnovers({ Period: { from, to } }) on ${acc} resolves (StartPeriod/EndPeriod)`, STALL_TEST, async () => {
        const rows = await client.register(acc).drCrTurnovers({ Period: { from, to } }, STALL)
        expect(Array.isArray(rows)).toBe(true)
      })

      it(`count() of ${acc}/Turnovers with a select counts the rows get() returns (#215)`, async () => {
        // On БП 3.0 a $select rolls the virtual table up by account, and /$count with it counts
        // those rows; without it, every account × ext-dimension × balanced-account row instead.
        // A closed past year, so a posting between the two reads cannot change the rows.
        const set = `${acc}/Turnovers(StartPeriod=datetime'2025-01-01T00:00:00',EndPeriod=datetime'2025-12-31T23:59:59')`
        const q = () => client.query(set).select('Account_Key', 'СуммаTurnoverDr')
        const [page, total] = await Promise.all([q().get(), q().count()])
        expect(total).toBe(page.value.length)
      }, 60_000)

      it(`recordsWithExtDimensions({ Period: { from, to }, Top }) on ${acc} resolves`, async () => {
        const rows = await client.register(acc).recordsWithExtDimensions({ Period: { from, to }, Top: 1 }, TOP)
        expect(Array.isArray(rows)).toBe(true)
      }, 30_000)

      it(`extDimensions() on ${acc} resolves (no parameters)`, async () => {
        const rows = await client.register(acc).extDimensions(TOP)
        expect(Array.isArray(rows)).toBe(true)
      }, 30_000)

      it(`balance/turnovers on the accounting register ${acc} resolve`, STALL_TEST, async () => {
        expect(Array.isArray(await client.register(acc).balance({ Period: to }, STALL))).toBe(true)
        expect(Array.isArray(await client.register(acc).turnovers({ Period: { from, to } }, STALL))).toBe(true)
      })
    }
  })
}
