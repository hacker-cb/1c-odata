// #390 — `consistency: 'checked'` on a register's virtual table, whose rows have no key in the EDMX: a
// `Balance` / `Turnovers` / `BalanceAndTurnovers` with `Dimensions=` is keyed by the dimensions it names (each
// aggregated row is one combination of them); without `Dimensions=` the key is the caller's (`key`). Checked live
// (GET only, УТ 11.5, 2026-12-06): `Balance(Dimensions='Номенклатура,Склад')/$count` and `$orderby` by the
// dimensions answer, and `$skip` pages them consistently; 1С takes no `Periodicity` (501).
import { BasicAuth, ConsistencyError, InvalidArgumentError, ODataV3Client } from '@1c-odata/client'
import { describe, expect, it, vi } from 'vitest'
import { functionArgsOfPath } from '../../src/schema-lookup.js'
import { testIndex, withCommonSets } from '../fixtures/schema.js'

type Row = Record<string, unknown>

const g = (n: number): string => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

/** A register whose Balance rows carry a reference, a primitive and a composite dimension. */
const index = testIndex(
  withCommonSets({
    entities: {
      AccumulationRegister_X_Balance: {
        Номенклатура_Key: 'Edm.Guid',
        Склад_Key: 'Edm.Guid',
        Серия: 'Edm.String',
        Объект: 'Edm.String',
        Объект_Type: 'Edm.String',
        Партия: 'Edm.String',
        Партия_Key: 'Edm.String',
        КоличествоBalance: 'Edm.Double',
      },
      AccountingRegister_Y_Balance: {
        Account_Key: 'Edm.Guid',
        Организация_Key: 'Edm.Guid',
        ExtDimension1: 'Edm.String',
        ExtDimension1_Type: 'Edm.String',
        СуммаBalance: 'Edm.Double',
      },
      AccumulationRegister_X_Нечто: { Номенклатура_Key: 'Edm.Guid' },
    },
    sets: { AccountingRegister_Y: { Recorder: 'Edm.String', Recorder_Type: 'Edm.String', Period: 'Edm.DateTime' } },
    functions: {
      AccumulationRegister_X: {
        Balance: 'AccumulationRegister_X_Balance',
        Turnovers: 'AccumulationRegister_X_Turnover',
        BalanceAndTurnovers: 'AccumulationRegister_X_BalanceAndTurnover',
        Нечто: 'AccumulationRegister_X_Нечто',
      },
      AccountingRegister_Y: { Balance: 'AccountingRegister_Y_Balance' },
    },
  }),
)

/** A client over `rows`, paged by `$skip` / `$top`; `$count` answers `countOf(rows)`. */
function base1C(rows: Row[], pageOf?: (all: Row[], skip: number, top: number) => Row[]) {
  const urls: URL[] = []
  const fetch = vi.fn(async (input: string) => {
    const url = new URL(input)
    urls.push(url)
    if (url.pathname.endsWith('/$count')) return new Response(String(rows.length))
    const skip = Number(url.searchParams.get('$skip') ?? '0')
    const top = Number(url.searchParams.get('$top') ?? String(rows.length))
    const value = pageOf ? pageOf(rows, skip, top) : rows.slice(skip, skip + top)
    return new Response(JSON.stringify({ value }), { headers: { 'content-type': 'application/json' } })
  })
  const client = new ODataV3Client({
    baseUrl: 'http://1c.test/odata/standard.odata',
    auth: BasicAuth({ username: 'u', password: 'p' }),
    serverTimezone: 'Europe/Moscow',
    metadataIndex: index,
    fetch,
  })
  return { client, fetch, urls }
}

async function all<T>(it: AsyncIterable<T[]>): Promise<T[]> {
  const out: T[] = []
  for await (const page of it) out.push(...page)
  return out
}

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => {
      throw new Error('the read succeeded')
    },
    (e: unknown) => e,
  )
}

const reads = (urls: URL[]): URL[] => urls.filter((u) => !u.pathname.endsWith('/$count'))

describe('checked read of a virtual table keyed by its Dimensions= (#390)', () => {
  const B = "AccumulationRegister_X/Balance(Dimensions='Номенклатура,Склад')"
  const rows = Array.from({ length: 5 }, (_, i) => ({
    Номенклатура_Key: g(i % 2),
    Склад_Key: g(10 + i),
    КоличествоBalance: i,
  }))

  it('orders by the dimensions’ fields, counts before and after, reads every row once', async () => {
    const { client, urls, fetch } = base1C(rows)
    const got = await all(client.query(B).pages({ consistency: 'checked', pageSize: 2 }))
    expect(got).toHaveLength(5)
    expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Номенклатура_Key asc,Склад_Key asc')
    // The count goes to the virtual table's own /$count, its parameters kept.
    expect(decodeURIComponent(urls[0]?.pathname ?? '')).toContain("Balance(Dimensions='Номенклатура,Склад')/$count")
    expect(String(fetch.mock.calls.at(-1)?.[0])).toContain('/$count')
  })

  it('a primitive dimension keys by its field, a composite one by the field and its _Type', async () => {
    const { client, urls } = base1C([{ Серия: 'A', Объект: g(1), Объект_Type: 'StandardODATA.Catalog_X' }])
    await all(
      client.query("AccumulationRegister_X/Balance(Dimensions='Серия, Объект')").pages({ consistency: 'checked' }),
    )
    expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Серия asc,Объект asc,Объект_Type asc')
  })

  it('a key given must name the same fields — its order then orders the read', async () => {
    const { client, urls } = base1C(rows)
    await all(client.query(B).pages({ consistency: 'checked', key: ['Склад_Key', 'Номенклатура_Key'] }))
    expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Склад_Key asc,Номенклатура_Key asc')
    const e = await failure(() => all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key'] })))
    expect((e as InvalidArgumentError).argument).toBe('key')
  })

  it('a dimension the row’s schema does not hold is refused before any request', async () => {
    const { client, fetch } = base1C(rows)
    const e = await failure(() =>
      all(client.query("AccumulationRegister_X/Balance(Dimensions='Нет')").pages({ consistency: 'checked' })),
    )
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as Error).message).toContain('Нет_Key')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a select() must name every key field, as on a set', async () => {
    const { client, fetch } = base1C(rows)
    const e = await failure(() =>
      all(client.query(B).select('Номенклатура_Key', 'КоличествоBalance').pages({ consistency: 'checked' })),
    )
    expect((e as InvalidArgumentError).argument).toBe('select')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('Turnovers and BalanceAndTurnovers are keyed the same way', async () => {
    for (const fn of ['Turnovers', 'BalanceAndTurnovers']) {
      const { client, urls } = base1C([{ Номенклатура_Key: g(1) }])
      await all(
        client
          .query(`AccumulationRegister_X/${fn}(StartPeriod=datetime'2025-01-01T00:00:00',Dimensions='Номенклатура')`)
          .pages({ consistency: 'checked' }),
      )
      expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Номенклатура_Key asc')
    }
  })
})

describe('checked read of a virtual table without Dimensions= — the caller’s key (#390)', () => {
  const B = 'AccumulationRegister_X/Balance()'

  it('reads by the key given, each field checked against the row’s schema', async () => {
    const rows = [
      { Номенклатура_Key: g(1), Склад_Key: g(1) },
      { Номенклатура_Key: g(1), Склад_Key: g(2) },
      { Номенклатура_Key: g(2), Склад_Key: g(1) },
    ]
    const { client, urls } = base1C(rows)
    const got = await all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key', 'Склад_Key'] }))
    expect(got).toHaveLength(3)
    expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Номенклатура_Key asc,Склад_Key asc')
    const e = await failure(() => all(client.query(B).pages({ consistency: 'checked', key: ['Нет_Key'] })))
    expect((e as InvalidArgumentError).argument).toBe('key')
  })

  it('an incomplete key, two rows sharing it across a page boundary: read whole where the set holds still', async () => {
    const rows = [
      { Номенклатура_Key: g(1), Склад_Key: g(1) },
      { Номенклатура_Key: g(1), Склад_Key: g(2) },
      { Номенклатура_Key: g(2), Склад_Key: g(1) },
    ]
    const { client } = base1C(rows)
    const got = await all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key'], pageSize: 1 }))
    expect(got).toEqual(rows)
  })

  it('…and loud where 1С orders the rows sharing it otherwise between pages: the anchor is not taken for the other row', async () => {
    const A = { Номенклатура_Key: g(1), Склад_Key: g(1) }
    const Bb = { Номенклатура_Key: g(1), Склад_Key: g(2) }
    const C = { Номенклатура_Key: g(2), Склад_Key: g(1) }
    let call = 0
    // An order by an incomplete key is not total: a server may give the tied rows in another order on each request.
    const { client } = base1C([A, Bb, C], (_all, skip, top) =>
      (call++ % 2 === 0 ? [A, Bb, C] : [Bb, A, C]).slice(skip, skip + top),
    )
    const got: Row[] = []
    const e = await failure(async () => {
      for await (const page of client
        .query(B)
        .pages({ consistency: 'checked', key: ['Номенклатура_Key'], pageSize: 1 }))
        got.push(...page)
    })
    expect(e).toBeInstanceOf(ConsistencyError)
    expect(got.length).toBeLessThan(3)
  })

  it('a key without consistency: checked is refused', async () => {
    const { client } = base1C([])
    const e = await failure(() => all(client.query(B).pages({ key: ['Номенклатура_Key'] })))
    expect((e as InvalidArgumentError).argument).toBe('key')
  })

  it.each([[[]], [['']], [['A', 'A']], ['Номенклатура_Key']])('a malformed key %j is refused', async (key) => {
    const { client } = base1C([])
    const e = await failure(() => all(client.query(B).pages({ consistency: 'checked', key: key as never })))
    expect((e as InvalidArgumentError).argument).toBe('key')
  })
})

describe('review r-e84f47fd (#390)', () => {
  const B = 'AccumulationRegister_X/Balance()'

  it('an incomplete key, a row removed before the cursor and one written past it: the anchor is never taken for another row', async () => {
    // A, B share Номенклатура; C differs. After the first page A leaves the set and D joins at its end — the counts
    // stay equal. Told apart by the key alone, B would pass for the anchor A and be dropped unseen.
    const A = { Номенклатура_Key: g(1), Склад_Key: g(1) }
    const Bb = { Номенклатура_Key: g(1), Склад_Key: g(2) }
    const C = { Номенклатура_Key: g(2), Склад_Key: g(1) }
    const D = { Номенклатура_Key: g(3), Склад_Key: g(1) }
    let call = 0
    const { client } = base1C([A, Bb, C], (_all, skip, top) => {
      const now = call++ === 0 ? [A, Bb, C] : [Bb, C, D]
      return now.slice(skip, skip + top)
    })
    const got: Row[] = []
    const e = await failure(async () => {
      for await (const page of client
        .query(B)
        .pages({ consistency: 'checked', key: ['Номенклатура_Key'], pageSize: 1 }))
        got.push(...page)
    })
    expect(e).toBeInstanceOf(ConsistencyError)
    expect((e as ConsistencyError).reason).toBe('shift')
  })

  it('an incomplete key with the set unchanged: rows sharing it are all handed out', async () => {
    const rows = [
      { Номенклатура_Key: g(1), Склад_Key: g(1) },
      { Номенклатура_Key: g(1), Склад_Key: g(2) },
      { Номенклатура_Key: g(2), Склад_Key: g(1) },
    ]
    const { client } = base1C(rows)
    expect(await all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key'] }))).toHaveLength(3)
  })

  it('an accounting register’s Dimensions= gives no key — its rows group by account and subconto too', async () => {
    const { client, fetch } = base1C([])
    const e = await failure(() =>
      all(client.query("AccountingRegister_Y/Balance(Dimensions='Организация')").pages({ consistency: 'checked' })),
    )
    expect((e as InvalidArgumentError).argument).toBe('key')
    expect((e as Error).message).toContain('account')
    expect(fetch).not.toHaveBeenCalled()
    const rows = [{ Account_Key: g(1), Организация_Key: g(1), ExtDimension1: 'a', ExtDimension1_Type: 'Edm.String' }]
    const ok = base1C(rows)
    const key = ['Account_Key', 'Организация_Key', 'ExtDimension1', 'ExtDimension1_Type']
    expect(
      await all(
        ok.client
          .query("AccountingRegister_Y/Balance(Dimensions='Организация')")
          .pages({ consistency: 'checked', key }),
      ),
    ).toHaveLength(1)
  })

  it('a sparse key array is refused before any request', async () => {
    const { client, fetch } = base1C([])
    const key = ['Номенклатура_Key']
    key.length = 2
    const e = await failure(() => all(client.query(B).pages({ consistency: 'checked', key })))
    expect((e as InvalidArgumentError).argument).toBe('key')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a D_Key that is no reference does not stand for the dimension D', async () => {
    const { client, urls } = base1C([{ Партия: 'p', Партия_Key: 'x' }])
    await all(client.query("AccumulationRegister_X/Balance(Dimensions='Партия')").pages({ consistency: 'checked' }))
    expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Партия asc')
  })

  it('Dimensions named in another case, and a dimension named twice', async () => {
    const { client, urls } = base1C([{ Номенклатура_Key: g(1) }])
    await all(
      client
        .query("AccumulationRegister_X/Balance(dimensions='Номенклатура, Номенклатура')")
        .pages({ consistency: 'checked' }),
    )
    expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Номенклатура_Key asc')
  })
})

describe('review r-88198910 (#390)', () => {
  const B = 'AccumulationRegister_X/Balance()'
  const A = { Номенклатура_Key: g(1), Склад_Key: g(1) }
  const Bb = { Номенклатура_Key: g(1), Склад_Key: g(2) }
  const C = { Номенклатура_Key: g(1), Склад_Key: g(3) }

  it('a row of a page two back come again under an incomplete key is caught — the row passed over is never lost unseen', async () => {
    // Pages of one (two with the anchor) answered [A], [A, B], [B, A], [A]: every anchor matches, and C is never read.
    const answers = [[A], [A, Bb], [Bb, A], [A]]
    let call = 0
    const { client } = base1C([A, Bb, C], () => answers[call++] ?? [])
    const e = await failure(() =>
      all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key'], pageSize: 1 })),
    )
    expect(e).toBeInstanceOf(ConsistencyError)
    expect((e as ConsistencyError).reason).toBe('shift')
  })

  it('a resource of the anchor row changing between pages fails the read — the whole row is its identity', async () => {
    let call = 0
    const { client } = base1C([A, Bb], (_all, skip, top) => {
      const now = call++ === 0 ? [{ ...A, КоличествоBalance: 10 }, Bb] : [{ ...A, КоличествоBalance: 11 }, Bb]
      return now.slice(skip, skip + top)
    })
    const e = await failure(() =>
      all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key', 'Склад_Key'], pageSize: 1 })),
    )
    expect((e as ConsistencyError).reason).toBe('shift')
  })

  it('a nested value sent with its fields in another order is the same row — the anchor matches', async () => {
    let call = 0
    const { client } = base1C([A, Bb], (_all, skip, top) => {
      const nested = call++ === 0 ? { 'odata.x': { a: 1, b: 2 } } : { 'odata.x': { b: 2, a: 1 } }
      return [
        { ...A, ...nested },
        { ...Bb, ...nested },
      ].slice(skip, skip + top)
    })
    expect(
      await all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key', 'Склад_Key'], pageSize: 1 })),
    ).toHaveLength(2)
  })

  it('rows told apart whole keep nested values apart, and a field that is no plain value never breaks the read', async () => {
    const rows = [
      { ...A, 'odata.x': { toString: null, Код: 'A' } },
      { ...A, 'odata.x': { toString: null, Код: 'B' } },
    ]
    const { client } = base1C(rows)
    expect(await all(client.query(B).pages({ consistency: 'checked', key: ['Номенклатура_Key'] }))).toHaveLength(2)
  })
})

describe('checked read keyed by the schema (#390)', () => {
  it('a set’s key given must be the schema’s', async () => {
    const { client } = base1C([{ Ref_Key: g(1), Code: '1' }])
    expect(await all(client.query('Catalog_X').pages({ consistency: 'checked', key: ['Ref_Key'] }))).toHaveLength(1)
    const e = await failure(() => all(client.query('Catalog_X').pages({ consistency: 'checked', key: ['Code'] })))
    expect((e as InvalidArgumentError).argument).toBe('key')
  })

  it('another virtual table stays refused, with a key or without', async () => {
    const { client } = base1C([])
    const e = await failure(() =>
      all(client.query('AccumulationRegister_X/Нечто()').pages({ consistency: 'checked', key: ['Номенклатура_Key'] })),
    )
    // A virtual table the schema holds (no UnknownSchemaNameError), refused for taking no Dimensions.
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('consistency')
    expect((e as Error).message).toContain('have none in the schema')
  })
})

describe('functionArgsOfPath', () => {
  it.each([
    ["Balance(Dimensions='Номенклатура,Склад')", { Dimensions: 'Номенклатура,Склад' }],
    ['Balance()', {}],
    ['Balance', {}],
    [
      "Turnovers(StartPeriod=datetime'2025-01-01T00:00:00', Condition='Склад_Key eq guid''x'' and (a, b)', Dimensions='Номенклатура')",
      {
        StartPeriod: "datetime'2025-01-01T00:00:00'",
        Condition: "Склад_Key eq guid'x' and (a, b)",
        Dimensions: 'Номенклатура',
      },
    ],
  ])('%s', (rest, expected) => {
    expect(functionArgsOfPath(rest)).toEqual(expected)
  })

  it('no call: undefined', () => {
    expect(functionArgsOfPath('Balance(x')).toBeUndefined()
  })
})
