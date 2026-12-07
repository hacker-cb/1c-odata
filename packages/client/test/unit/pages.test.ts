// #376: reading by pages — `stream()` to the empty page, `pages()`, `consistency: 'checked'` and its
// `ConsistencyError`; #365 (`.raw()` on a status with no body); #356 (a non-signal in a register's `count: true`).

import { BasicAuth, ConsistencyError, InvalidArgumentError, ODataV3Client } from '@1c-odata/client'
import { describe, expect, it, vi } from 'vitest'
import { type SchemaSpec, testIndex, withCommonSets } from '../fixtures/schema.js'

const base = 'http://1c.test/odata/standard.odata'
const guid = (i: number) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`

/**
 * A `Catalog_X` of `n` rows answered by offset — `pageOf` may shape each page (a short one mid-set, a set
 * written meanwhile) — and its `$count`; every request URL recorded.
 */
function base1C(
  n: number,
  pageOf?: (all: Row[], skip: number, top: number, call: number) => Row[],
  spec: SchemaSpec = {},
  countOf: (all: Row[]) => number = (all) => all.length,
) {
  const rows: Row[] = Array.from({ length: n }, (_, i) => ({ Ref_Key: guid(i), Code: `C${i}` }))
  const urls: URL[] = []
  let call = 0
  const fetch = vi.fn(async (input: string) => {
    const url = new URL(input)
    urls.push(url)
    if (url.pathname.endsWith('/$count')) return new Response(String(countOf(rows)))
    const skip = Number(url.searchParams.get('$skip') ?? '0')
    const top = Number(url.searchParams.get('$top') ?? String(rows.length))
    const value = pageOf ? pageOf(rows, skip, top, call++) : rows.slice(skip, skip + top)
    return new Response(JSON.stringify({ value }), { headers: { 'content-type': 'application/json' } })
  })
  const client = new ODataV3Client({
    baseUrl: base,
    auth: BasicAuth({ username: 'u', password: 'p' }),
    serverTimezone: 'Europe/Moscow',
    metadataIndex: testIndex(withCommonSets(spec)),
    fetch,
  })
  return { rows, urls, client, fetch }
}
type Row = { Ref_Key: string; Code: string }

const reads = (urls: URL[]) => urls.filter((u) => !u.pathname.endsWith('/$count'))
const counts = (urls: URL[]) => urls.filter((u) => u.pathname.endsWith('/$count'))

async function all<R>(it: AsyncIterable<R>): Promise<R[]> {
  const out: R[] = []
  for await (const x of it) out.push(x)
  return out
}

describe('stream() / pages() — to the empty page (#376)', () => {
  it('a short page mid-set is no end: the read goes on to the empty page, $skip by the rows brought', async () => {
    // 1С hands a page of 3 where 5 were asked, then the rest.
    const { urls, client } = base1C(12, (all, skip, top, call) => all.slice(skip, skip + (call === 0 ? 3 : top)))
    const got = await all(client.query<Row>('Catalog_X').stream({ pageSize: 5 }))
    expect(got.map((r) => r.Code)).toEqual(Array.from({ length: 12 }, (_, i) => `C${i}`))
    expect(reads(urls).map((u) => u.searchParams.get('$skip'))).toEqual(['0', '3', '8', '12'])
  })

  it('pages() yields each request’s rows as an array, never an empty one; one request more for the end', async () => {
    const { urls, client } = base1C(7)
    const pages = await all(client.query<Row>('Catalog_X').pages({ pageSize: 3 }))
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1])
    expect(reads(urls)).toHaveLength(4)
  })

  it('.top(N) caps the read with no request past the N-th row', async () => {
    const { urls, client } = base1C(50)
    const pages = await all(client.query<Row>('Catalog_X').top(7).skip(2).pages({ pageSize: 5 }))
    expect(pages.flat().map((r) => r.Code)).toEqual(['C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'])
    expect(reads(urls).map((u) => [u.searchParams.get('$skip'), u.searchParams.get('$top')])).toEqual([
      ['2', '5'],
      ['7', '2'],
    ])
  })

  it('a query with withCount() is refused before any request — 1С ignores $skip / $top beside $inlinecount', async () => {
    const { client, fetch } = base1C(4)
    const e = await all(client.query<Row>('Catalog_X').withCount().pages({ pageSize: 10 })).catch((err: unknown) => err)
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('withCount')
    expect((e as Error).message).toMatch(/count\(\)/)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('the query is read as it stood at the first next(): a filter set later does not reach the pages', async () => {
    const { urls, client } = base1C(4)
    const q = client.query<Row>('Catalog_X').filter((f) => f.Code.ne('A'))
    const it = q.pages({ pageSize: 2 })[Symbol.asyncIterator]()
    await it.next()
    q.filter((f) => f.Code.ne('B'))
    while (!(await it.next()).done) {
      /* drain */
    }
    for (const u of reads(urls)) expect(u.searchParams.get('$filter')).toBe("Code ne 'A'")
  })

  it.each([
    ['pages', 0],
    ['stream', 1.5],
    // `null` is no size and no default either (#406).
    ['pages', null],
    ['stream', null],
  ] as const)('%s({ pageSize: %s }) is an InvalidArgumentError naming the method', async (method, pageSize) => {
    const { client, urls } = base1C(1)
    const e = await all(
      client.query('Catalog_X')[method]({ pageSize: pageSize as number }) as AsyncIterable<unknown>,
    ).catch((err: unknown) => err)
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe(`${method}({ pageSize })`)
    expect((e as InvalidArgumentError).received).toBe(pageSize)
    expect(urls).toHaveLength(0)
  })
})

describe("consistency: 'checked' (#376)", () => {
  it('orders by the key, counts before and after by the $filter alone, and reads the set whole', async () => {
    const { urls, client } = base1C(5)
    const q = client
      .query<Row>('Catalog_X')
      .select('Ref_Key', 'Code')
      .filter((f) => f.Code.ne('x'))
    const got = await all(q.pages({ pageSize: 2, consistency: 'checked' }))
    expect(got.flat()).toHaveLength(5)
    for (const u of reads(urls)) expect(u.searchParams.get('$orderby')).toBe('Ref_Key asc')
    const c = counts(urls)
    expect(c).toHaveLength(2)
    expect(urls[0]?.pathname.endsWith('/$count')).toBe(true)
    expect(urls.at(-1)?.pathname.endsWith('/$count')).toBe(true)
    for (const u of c) {
      expect(u.searchParams.get('$filter')).toBe("Code ne 'x'")
      expect(u.searchParams.has('$select')).toBe(false)
    }
  })

  it('a row written before the cursor mid-read moves the page boundary: reason shift, before the next page is handed out', async () => {
    let inserted = false
    const { client, urls } = base1C(6, (all, skip, top) => {
      const page = all.slice(skip, skip + top)
      if (!inserted && skip === 0) {
        inserted = true
        all.unshift({ Ref_Key: guid(99), Code: 'NEW' })
      }
      return page
    })
    const got: Row[] = []
    const e = await (async () => {
      for await (const p of client.query<Row>('Catalog_X').pages({ pageSize: 3, consistency: 'checked' }))
        got.push(...p)
    })().catch((err: unknown) => err)
    expect(e).toBeInstanceOf(ConsistencyError)
    expect(e).toMatchObject({ entitySet: 'Catalog_X', reason: 'shift', counted: 6, countedAfter: undefined })
    expect(got.map((r) => r.Code)).toEqual(['C0', 'C1', 'C2'])
    // The second page asked from one row back, one row more: its anchor.
    expect(reads(urls).map((u) => [u.searchParams.get('$skip'), u.searchParams.get('$top')])).toEqual([
      ['0', '3'],
      ['2', '4'],
    ])
  })

  it('a removal before the cursor balanced by a write past it (U3) is a shift, not a silent skip', async () => {
    let changed = false
    const { client } = base1C(6, (all, skip, top) => {
      const page = all.slice(skip, skip + top)
      if (!changed && skip === 0) {
        changed = true
        all.splice(0, 1)
        all.push({ Ref_Key: guid(50), Code: 'G' })
      }
      return page
    })
    const e = await all(client.query<Row>('Catalog_X').pages({ pageSize: 2, consistency: 'checked' })).catch(
      (err: unknown) => err,
    )
    expect(e).toMatchObject({ reason: 'shift' })
  })

  it('the anchor matching, it is dropped: no row handed out twice, the read whole', async () => {
    const { client, urls } = base1C(5)
    const got = (await all(client.query<Row>('Catalog_X').pages({ pageSize: 2, consistency: 'checked' }))).flat()
    expect(got.map((r) => r.Code)).toEqual(['C0', 'C1', 'C2', 'C3', 'C4'])
    expect(reads(urls).map((u) => u.searchParams.get('$skip'))).toEqual(['0', '1', '3', '4'])
  })

  it('more distinct rows than the window held stops the read at once: reason rows, countedAfter undefined', async () => {
    // A $count below the rows the set holds: the first page already reads past the window.
    const { urls, client } = base1C(6, undefined, {}, () => 3)
    const e = await all(client.query<Row>('Catalog_X').pages({ pageSize: 4, consistency: 'checked' })).catch(
      (err: unknown) => err,
    )
    expect(e).toBeInstanceOf(ConsistencyError)
    expect(e).toMatchObject({ reason: 'rows', counted: 3, countedAfter: undefined, distinct: 4, expected: 3 })
    expect(counts(urls)).toHaveLength(1)
  })

  it('the counts differing at the end is reason count', async () => {
    let n = 4
    const { client } = base1C(4, undefined, {}, (rows) => {
      const c = n
      n = rows.length + 1
      return c
    })
    const e = await all(client.query<Row>('Catalog_X').pages({ pageSize: 10, consistency: 'checked' })).catch(
      (err: unknown) => err,
    )
    expect(e).toMatchObject({ reason: 'count', counted: 4, countedAfter: 5, distinct: 4 })
  })

  it('a row twice within one page is handed out once, counted as a duplicate', async () => {
    const { client } = base1C(2, (all, skip) => (skip === 0 ? [all[0] as Row, all[0] as Row, all[1] as Row] : []))
    const got: Row[] = []
    const e = await (async () => {
      for await (const p of client.query<Row>('Catalog_X').pages({ pageSize: 3, consistency: 'checked' }))
        got.push(...p)
    })().catch((err: unknown) => err)
    expect(got.map((r) => r.Code)).toEqual(['C0', 'C1'])
    // The reply took the offset one row past the set: the next page finds no anchor.
    expect(e).toMatchObject({ reason: 'shift', duplicates: 1, distinct: 2 })
  })

  it('a row without its key field is a ParseError, never a key of null', async () => {
    const { client } = base1C(1, () => [{ Code: 'C0' } as Row])
    const e = await all(client.query<Row>('Catalog_X').stream({ consistency: 'checked' })).catch((err: unknown) => err)
    expect((e as Error).name).toBe('ParseError')
    expect((e as Error).message).toMatch(/no key field Ref_Key/)
  })

  it('a select() with a hole from untyped code is no platform TypeError', async () => {
    const { client } = base1C(2)
    const q = client.query<Row>('Catalog_X').select('Ref_Key', undefined as never)
    expect(await all(q.stream({ consistency: 'checked' }))).toHaveLength(2)
  })

  it('a server that ignores $skip, repeating the anchor, ends with reason shift — never a read without end', async () => {
    const { client } = base1C(1, (all) => [all[0] as Row, all[0] as Row])
    const e = await all(client.query<Row>('Catalog_X').pages({ pageSize: 1, consistency: 'checked' })).catch(
      (err: unknown) => err,
    )
    expect(e).toMatchObject({ reason: 'shift' })
  })

  it('an empty date in the key is a key value, not a missing field', async () => {
    const rows = [
      { Period: '0001-01-01T00:00:00', Имя: 'a' },
      { Period: '2026-01-01T00:00:00', Имя: 'a' },
    ]
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname.endsWith('/$count')) return new Response(String(rows.length))
      const skip = Number(url.searchParams.get('$skip') ?? '0')
      const top = Number(url.searchParams.get('$top') ?? '10')
      return new Response(JSON.stringify({ value: rows.slice(skip, skip + top) }), {
        headers: { 'content-type': 'application/json' },
      })
    })
    const client = new ODataV3Client({
      baseUrl: base,
      auth: BasicAuth({ username: 'u', password: 'p' }),
      serverTimezone: 'Europe/Moscow',
      metadataIndex: testIndex({
        sets: {
          InformationRegister_R: { properties: { Period: 'Edm.DateTime', Имя: 'Edm.String' }, key: ['Period', 'Имя'] },
        },
      }),
      fetch,
    })
    expect(
      await all(client.query('InformationRegister_R').stream({ pageSize: 1, consistency: 'checked' })),
    ).toHaveLength(2)
  })

  it('the builder’s arrays changed after the first next() do not reach the pages', async () => {
    const { urls, client } = base1C(4)
    const q = client.query<Row>('Catalog_X').select('Ref_Key', 'Code')
    const it = q.pages({ pageSize: 2, consistency: 'checked' })[Symbol.asyncIterator]()
    await it.next()
    ;(q.state.select as string[])[0] = 'Code'
    while (!(await it.next()).done) {
      /* drain */
    }
    for (const u of reads(urls)) expect(u.searchParams.get('$select')).toBe('Ref_Key,Code')
  })

  it('.top(0) with checked is still refused where the rows have no key', async () => {
    const { client, fetch } = base1C(1)
    const e = await all(
      client.query('AccumulationRegister_X/Balance()').top(0).stream({ consistency: 'checked' }),
    ).catch((err: unknown) => err)
    // No Dimensions= and no key (#390): the key is the caller's to name.
    expect((e as InvalidArgumentError).argument).toBe('key')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a server that answers one row per request fails a checked read with reason rows — never a row skipped unseen', async () => {
    const { client } = base1C(3, (all, skip) => all.slice(skip, skip + 1))
    const got: Row[] = []
    const e = await (async () => {
      for await (const p of client.query<Row>('Catalog_X').pages({ pageSize: 5, consistency: 'checked' }))
        got.push(...p)
    })().catch((err: unknown) => err)
    // The second page brings its anchor alone: the read ends there, short of the window.
    expect(got.map((r) => r.Code)).toEqual(['C0'])
    expect(e).toMatchObject({ reason: 'rows', distinct: 1, expected: 3 })
  })

  it('.top() / .skip() — the window: min(top, counted − skip)', async () => {
    const { client } = base1C(10)
    expect((await all(client.query<Row>('Catalog_X').skip(8).top(5).stream({ consistency: 'checked' }))).length).toBe(2)
    expect((await all(client.query<Row>('Catalog_X').skip(2).top(3).stream({ consistency: 'checked' }))).length).toBe(3)
  })

  it('an orderBy() of its own that names the key is kept; one leaving it out is refused before any request', async () => {
    const ok = base1C(3)
    await all(
      ok.client.query<Row>('Catalog_X').orderBy('Code', 'desc').orderBy('Ref_Key').stream({ consistency: 'checked' }),
    )
    expect(reads(ok.urls)[0]?.searchParams.get('$orderby')).toBe('Code desc,Ref_Key asc')
    const bad = base1C(3)
    const e = await all(bad.client.query<Row>('Catalog_X').orderBy('Code').stream({ consistency: 'checked' })).catch(
      (err: unknown) => err,
    )
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('orderBy')
    expect(bad.fetch).not.toHaveBeenCalled()
  })

  it('a select() leaving a key field out is refused before any request; * and ** keep it', async () => {
    const bad = base1C(3)
    const e = await all(bad.client.query<Row>('Catalog_X').select('Code').stream({ consistency: 'checked' })).catch(
      (err: unknown) => err,
    )
    expect((e as InvalidArgumentError).argument).toBe('select')
    expect(bad.fetch).not.toHaveBeenCalled()
    const star = base1C(2)
    expect(
      await all(star.client.query<Row>('Catalog_X').headersOnly().stream({ consistency: 'checked' })),
    ).toHaveLength(2)
  })

  it('a virtual table without Dimensions= or a key is refused before any request, saying what makes one (#390)', async () => {
    const { client, fetch } = base1C(1)
    const e = await all(client.query('AccumulationRegister_X/Balance()').stream({ consistency: 'checked' })).catch(
      (err: unknown) => err,
    )
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('key')
    expect((e as Error).message).toMatch(/Dimensions=.*key/)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a register’s record sets are ordered by the recorder, the key its set declares', async () => {
    const { client, urls } = base1C(0, undefined, {
      sets: {
        AccumulationRegister_R: {
          properties: { Recorder: 'Edm.String', Recorder_Type: 'Edm.String' },
          key: ['Recorder', 'Recorder_Type'],
        },
      },
    })
    await all(client.query('AccumulationRegister_R').stream({ consistency: 'checked' }))
    expect(reads(urls)[0]?.searchParams.get('$orderby')).toBe('Recorder asc,Recorder_Type asc')
  })

  it('a consistency other than checked is refused', async () => {
    const { client } = base1C(1)
    const e = await all(client.query('Catalog_X').pages({ consistency: 'all' as never })).catch((err: unknown) => err)
    expect((e as InvalidArgumentError).argument).toBe('consistency')
  })
})

describe('register(…) request options from a class’s prototype (#382 review)', () => {
  it('a signal getter on the prototype is honoured, not dropped by the object rest', async () => {
    const { client, fetch } = base1C(0)
    class Opts {
      count = true as const
      get signal(): AbortSignal {
        return AbortSignal.abort(new Error('stop'))
      }
    }
    const e = await client
      .register('AccumulationRegister_X')
      .balance({}, new Opts())
      .catch((err: unknown) => err)
    expect((e as Error).message).toBe('stop')
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('.raw() on a status with no body (#365)', () => {
  it.each([204, 304])('returns the Response with status %s and no body', async (status) => {
    const client = new ODataV3Client({
      baseUrl: base,
      auth: BasicAuth({ username: 'u', password: 'p' }),
      serverTimezone: 'Europe/Moscow',
      metadataIndex: testIndex(withCommonSets()),
      fetch: async () => new Response(null, { status }),
    })
    const res = await client.query('Catalog_X').raw()
    expect(res.status).toBe(status)
    expect(await res.text()).toBe('')
  })
})

describe('register(…, { count: true }) with a signal that is no AbortSignal (#356)', () => {
  it('is an InvalidArgumentError naming the signal, no platform TypeError, nothing sent', async () => {
    const { client, fetch } = base1C(0)
    const e = await client
      .register('AccumulationRegister_X')
      .balance({}, { count: true, signal: 'stop' as never })
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('signal')
    expect(fetch).not.toHaveBeenCalled()
  })
})
