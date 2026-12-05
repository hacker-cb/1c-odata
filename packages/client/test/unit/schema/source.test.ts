import { type Schema, type SchemaEvent, SchemaSource, type SchemaStore } from '@1c-odata/client'
import { INDEX_FORMAT_VERSION, schemaFingerprint, schemaKey, selfHealing } from '@1c-odata/client/internal'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())
afterEach(() => vi.restoreAllMocks())

const edmx = (code = 'Code') => `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Catalog_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="${code}" Type="Edm.String" Nullable="false" MaxLength="3"/>
      </EntityType>
      <EntityType Name="Catalog_Y">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Catalog_X" EntityType="StandardODATA.Catalog_X"/>
        <EntitySet Name="Catalog_Y" EntityType="StandardODATA.Catalog_Y"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

const conn = {
  baseUrl: 'http://example.test/odata',
  auth: { username: 'u', password: 'p' },
  serverTimezone: 'Europe/Moscow',
}

/**
 * `$metadata` of example.test: each answer the next of `bodies` (the last repeats) — a string is EDMX, a number a
 * status; `gate`, where given, holds every answer until it resolves. `calls()` counts requests.
 */
function stub(bodies: Array<string | number> = [edmx()], gate?: Promise<void>) {
  let n = 0
  server.use(
    http.get('http://example.test/odata/$metadata', async () => {
      const body = bodies[Math.min(n, bodies.length - 1)] as string | number
      n++
      if (gate !== undefined) await gate
      return typeof body === 'number'
        ? HttpResponse.text('down', { status: body })
        : HttpResponse.text(body, { headers: { 'Content-Type': 'application/xml' } })
    }),
  )
  return { calls: () => n }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** A single attempt: a status reaches the test at once. */
const source = (opts: ConstructorParameters<typeof SchemaSource>[0] = {}) => new SchemaSource({ retry: false, ...opts })

/** Settle every promise callback queued, a background load's included, without any timer. */
const settle = () => new Promise<void>((r) => setImmediate(r))

/** `Date.now()` under the test's control; the event loop's timers stay real (msw needs them). */
function clock(start = 1_700_000_000_000) {
  let now = start
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  return {
    advance(ms: number) {
      now += ms
    },
  }
}

describe('SchemaSource.get', () => {
  it('loads a base once and answers from memory after', async () => {
    const s = stub()
    const schemas = source()
    const a = await schemas.get(conn)
    const b = await schemas.get(conn)
    expect(s.calls()).toBe(1)
    expect(b).toBe(a)
    expect(a.index.entitySetToType.Catalog_X).toBe('Catalog_X')
    expect(a.key).toBe(schemaKey(conn))
    expect(Object.isFrozen(a)).toBe(true)
  })

  it('joins concurrent calls into one download', async () => {
    const gate = deferred()
    const s = stub([edmx()], gate.promise)
    const schemas = source()
    // One synchronous block: the gets' request leaves after the refresh is called, so the refresh takes it (#384).
    const all = Promise.all([schemas.get(conn), schemas.get(conn), schemas.refresh(conn)])
    await settle()
    gate.resolve()
    const [a, b, c] = await all
    expect(s.calls()).toBe(1)
    expect(b).toBe(a)
    expect(c).toBe(a)
  })

  it('builds the index without a shape: a connection shape is no part of the schema (#367)', async () => {
    stub()
    const schemas = source()
    const a = await schemas.get({ ...conn, shape: { int64Mode: 'string' } })
    expect(a.index).not.toHaveProperty('shape')
    expect(await schemas.get(conn)).toBe(a)
  })

  it('loads again after a failed first load — the caller of the first one got its error', async () => {
    const s = stub([503, edmx()])
    const schemas = source()
    await expect(schemas.get(conn)).rejects.toMatchObject({ status: 503 })
    expect((await schemas.get(conn)).index.entitySetToType.Catalog_X).toBe('Catalog_X')
    expect(s.calls()).toBe(2)
  })

  it('checks the connection before anything — no handler set for a bad one', async () => {
    const schemas = source()
    await expect(schemas.get({ ...conn, baseUrl: 'http://u:p@example.test/odata' })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'baseUrl',
    })
    await expect(schemas.get(null as never)).rejects.toMatchObject({ name: 'InvalidArgumentError' })
    // serverTimezone is not used for the schema, so not needed.
    stub()
    await expect(schemas.get({ ...conn, serverTimezone: undefined } as never)).resolves.toBeDefined()
  })
})

describe('SchemaSource — the cache key', () => {
  it('is the root and the user name: another user loads its own, another password does not', async () => {
    const s = stub()
    const schemas = source()
    const a = await schemas.get(conn)
    expect(await schemas.get({ ...conn, auth: { username: 'u', password: 'other' } })).toBe(a)
    const b = await schemas.get({ ...conn, auth: { username: 'v', password: 'p' } })
    expect(b).not.toBe(a)
    expect(s.calls()).toBe(2)
  })

  it('is the address requests go to: case of scheme and host, default port, trailing slashes, the path as parsed', () => {
    const key = (baseUrl: string) => schemaKey({ baseUrl, auth: { username: 'u' } })
    expect(key('HTTP://Example.TEST:80/odata/')).toBe(key('http://example.test/odata'))
    // The address requests go to: one address, one key; two addresses, two keys.
    expect(key('http://example.test/база/odata')).toBe(key('http://example.test/%D0%B1%D0%B0%D0%B7%D0%B0/odata'))
    expect(key('http://example.test/odata')).not.toBe(key('http://example.test/odata//.'))
    expect(key('http://example.test\\base1/odata')).not.toBe(key('http://example.test\\base2/odata'))
    expect(key('http://example.test\\base1/odata')).toBe(key('http://example.test/base1/odata'))
    expect(key('http://example.test/odata')).not.toBe(key('http://example.test/odata2'))
    expect(key('http://x:y@example.test/odata?q=1#f')).toBe(key('http://example.test/odata'))
    expect(key('http://example.test/odata')).not.toContain('"p"')
  })
})

describe('SchemaSource.peek / delete', () => {
  it('peek answers from memory only; delete forgets', async () => {
    const s = stub()
    const schemas = source()
    expect(schemas.peek(conn)).toBeUndefined()
    const a = await schemas.get(conn)
    expect(schemas.peek({ baseUrl: 'http://example.test/odata/', auth: { username: 'u', password: '' } })).toBe(a)
    schemas.delete(conn)
    expect(schemas.peek(conn)).toBeUndefined()
    expect(await schemas.get(conn)).not.toBe(a)
    expect(s.calls()).toBe(2)
  })
})

describe('SchemaSource — ttl', () => {
  it('past ttl answers with the old schema at once and loads a new one in the background', async () => {
    const t = clock()
    const gate = deferred()
    const s = stub([edmx(), edmx('Code2')])
    const schemas = source({ ttl: 1000, refreshWindow: 0 })
    const old = await schemas.get(conn)
    t.advance(1000)
    server.use(
      http.get('http://example.test/odata/$metadata', async () => {
        await gate.promise
        return HttpResponse.text(edmx('Code2'), { headers: { 'Content-Type': 'application/xml' } })
      }),
    )
    expect(await schemas.get(conn)).toBe(old) // no wait for the refresh
    expect(await schemas.get(conn)).toBe(old) // a second call during it starts no second load
    gate.resolve()
    await vi.waitFor(() => expect(schemas.peek(conn)).not.toBe(old))
    expect(schemas.peek(conn)?.index.schemas.Catalog_X?.properties).toHaveProperty('Code2')
    expect(s.calls()).toBe(1) // the second answer came from the override above
  })

  it('a failed background load leaves the old schema, tells onEvent, and is not retried within refreshWindow', async () => {
    const t = clock()
    const events: SchemaEvent[] = []
    const s = stub([edmx(), 503])
    const schemas = source({ ttl: 1000, refreshWindow: 5000, onEvent: (e) => events.push(e) })
    const old = await schemas.get(conn)
    // The window counts from the initial load too: past ttl, no load before it has passed.
    t.advance(1000)
    expect(await schemas.get(conn)).toBe(old)
    await settle()
    expect(s.calls()).toBe(1)
    t.advance(4000)
    expect(await schemas.get(conn)).toBe(old)
    await vi.waitFor(() => expect(events.map((e) => e.type)).toContain('load-failed'))
    t.advance(4999)
    expect(await schemas.get(conn)).toBe(old)
    await settle()
    expect(s.calls()).toBe(2)
    t.advance(1)
    expect(await schemas.get(conn)).toBe(old)
    await vi.waitFor(() => expect(s.calls()).toBe(3))
    expect(events.find((e) => e.type === 'load-failed')).toMatchObject({ reason: 'expired', key: schemaKey(conn) })
  })

  it('ttl: Infinity never goes stale', async () => {
    const t = clock()
    const s = stub()
    const schemas = source({ ttl: Number.POSITIVE_INFINITY })
    const a = await schemas.get(conn)
    t.advance(10 * 365 * 86_400_000)
    expect(await schemas.get(conn)).toBe(a)
    await settle()
    expect(s.calls()).toBe(1)
  })

  it('defaults to 24 h', async () => {
    const t = clock()
    const s = stub()
    const schemas = source()
    await schemas.get(conn)
    t.advance(86_400_000 - 1)
    await schemas.get(conn)
    await settle()
    expect(s.calls()).toBe(1)
    t.advance(1)
    await schemas.get(conn)
    await vi.waitFor(() => expect(s.calls()).toBe(2))
  })
})

describe('SchemaSource.refresh', () => {
  it('loads again by default, and the new snapshot replaces the old', async () => {
    const s = stub([edmx(), edmx('Code2')])
    const schemas = source()
    const old = await schemas.get(conn)
    const fresh = await schemas.refresh(conn)
    expect(fresh).not.toBe(old)
    expect(schemas.peek(conn)).toBe(fresh)
    expect(fresh.index.schemas.Catalog_X?.properties).toHaveProperty('Code2')
    expect(old.index.schemas.Catalog_X?.properties).toHaveProperty('Code') // the old snapshot is untouched
    expect(s.calls()).toBe(2)
  })

  it('no get waits for it: the old schema answers while it runs', async () => {
    const schemas = source()
    stub()
    const old = await schemas.get(conn)
    const gate = deferred()
    stub([edmx('Code2')], gate.promise)
    const refreshing = schemas.refresh(conn)
    expect(await schemas.get(conn)).toBe(old)
    gate.resolve()
    expect(await refreshing).not.toBe(old)
  })

  it('ifOlderThan: within it the schema comes back with no request; past it, a load', async () => {
    const t = clock()
    const s = stub([edmx(), edmx('Code2')])
    const schemas = source()
    const old = await schemas.get(conn)
    t.advance(59_999)
    expect(await schemas.refresh(conn, { ifOlderThan: schemas.refreshWindow })).toBe(old)
    expect(s.calls()).toBe(1)
    t.advance(1)
    expect(await schemas.refresh(conn, { ifOlderThan: schemas.refreshWindow })).not.toBe(old)
    expect(s.calls()).toBe(2)
  })

  it('ifOlderThan counts from the last attempt: a failed one within it is thrown again, with no request', async () => {
    const t = clock()
    const s = stub([edmx(), 503, edmx('Code2')])
    const schemas = source()
    await schemas.get(conn)
    t.advance(120_000)
    const failure = await schemas.refresh(conn).catch((e: unknown) => e)
    expect(failure).toMatchObject({ status: 503 })
    t.advance(30_000)
    await expect(schemas.refresh(conn, { ifOlderThan: 60_000 })).rejects.toBe(failure)
    expect(s.calls()).toBe(2)
    // An explicit refresh goes past the window.
    await expect(schemas.refresh(conn)).resolves.toBeDefined()
    expect(s.calls()).toBe(3)
  })

  it('refuses an ifOlderThan that is no non-negative number', async () => {
    const schemas = source()
    await expect(schemas.refresh(conn, { ifOlderThan: -1 })).rejects.toMatchObject({ argument: 'ifOlderThan' })
    await expect(schemas.refresh(conn, { ifOlderThan: '60s' as never })).rejects.toMatchObject({
      argument: 'ifOlderThan',
    })
  })

  it('goes to 1С, not to the store', async () => {
    const s = stub()
    const store = memoryStore()
    const schemas = source({ store })
    await schemas.get(conn)
    await schemas.refresh(conn)
    expect(s.calls()).toBe(2)
    expect(store.gets).toBe(1)
  })
})

describe('SchemaSource — signal', () => {
  it('an aborted signal starts nothing', async () => {
    const schemas = source()
    const c = new AbortController()
    c.abort(new Error('stop'))
    await expect(schemas.get(conn, { signal: c.signal })).rejects.toThrow('stop')
    await expect(schemas.refresh(conn, { signal: c.signal })).rejects.toThrow('stop')
  })

  it("an abort ends this call's wait; the load goes on for the others", async () => {
    const gate = deferred()
    const s = stub([edmx()], gate.promise)
    const schemas = source()
    const c = new AbortController()
    const mine = schemas.get(conn, { signal: c.signal })
    const theirs = schemas.get(conn)
    await settle()
    c.abort(new Error('stop'))
    await expect(mine).rejects.toThrow('stop')
    gate.resolve()
    expect((await theirs).index.entitySetToType.Catalog_X).toBe('Catalog_X')
    expect(s.calls()).toBe(1)
  })

  it('refuses a signal that is no AbortSignal', async () => {
    const schemas = source()
    await expect(schemas.get(conn, { signal: {} as never })).rejects.toMatchObject({ argument: 'signal' })
  })
})

function memoryStore(init: Record<string, string> = {}) {
  const data = new Map(Object.entries(init))
  const store: SchemaStore & { data: Map<string, string>; gets: number; sets: number } = {
    data,
    gets: 0,
    sets: 0,
    async get(key) {
      store.gets++
      return data.get(key)
    },
    async set(key, value) {
      store.sets++
      data.set(key, value)
    },
  }
  return store
}

describe('SchemaSource — store', () => {
  it('writes each load from 1С; a second source reads it with no download', async () => {
    const s = stub()
    const store = memoryStore()
    const first = await source({ store }).get(conn)
    expect(store.sets).toBe(1)
    const second = await source({ store }).get(conn)
    expect(s.calls()).toBe(1)
    expect(second.index).toEqual(first.index)
    expect(second.loadedAt).toBe(first.loadedAt)
    expect(second.fingerprint.index).toBe(first.fingerprint.index)
    const value = JSON.parse(store.data.get(schemaKey(conn)) as string)
    expect(value).toMatchObject({ format: 1, indexFormat: INDEX_FORMAT_VERSION, key: schemaKey(conn) })
  })

  it.each([
    ['another format version', (v: Record<string, unknown>) => ({ ...v, format: 2 })],
    ['another index format version', (v: Record<string, unknown>) => ({ ...v, indexFormat: INDEX_FORMAT_VERSION + 1 })],
    ['another key', (v: Record<string, unknown>) => ({ ...v, key: 'other' })],
  ])('reads a value of %s as a miss', async (_, change) => {
    const s = stub()
    const store = memoryStore()
    await source({ store }).get(conn)
    const key = schemaKey(conn)
    store.data.set(key, JSON.stringify(change(JSON.parse(store.data.get(key) as string))))
    await source({ store }).get(conn)
    expect(s.calls()).toBe(2)
  })

  it('reads a value older than ttl as a miss', async () => {
    const t = clock()
    const s = stub()
    const store = memoryStore()
    await source({ store, ttl: 1000 }).get(conn)
    t.advance(1000)
    await source({ store, ttl: 1000 }).get(conn)
    expect(s.calls()).toBe(2)
  })

  it('a broken value, a failing get and a failing set reach onEvent; the load goes on', async () => {
    const s = stub()
    const events: SchemaEvent[] = []
    const broken = memoryStore({ [schemaKey(conn)]: '{not json' })
    await source({ store: broken, onEvent: (e) => events.push(e) }).get(conn)
    const failing: SchemaStore = {
      get: () => Promise.reject(new Error('get down')),
      set: () => Promise.reject(new Error('set down')),
    }
    const schema = await source({ store: failing, onEvent: (e) => events.push(e) }).get(conn)
    expect(schema.index.entitySetToType.Catalog_X).toBe('Catalog_X')
    expect(s.calls()).toBe(2)
    expect(events.filter((e) => e.type === 'store-error').map((e) => (e as { operation: string }).operation)).toEqual([
      'get',
      'get',
      'set',
    ])
  })

  it('a stored index that fails validation is a miss', async () => {
    const s = stub()
    const store = memoryStore()
    await source({ store }).get(conn)
    const key = schemaKey(conn)
    const value = JSON.parse(store.data.get(key) as string)
    value.index.schemaNamespace = ''
    store.data.set(key, JSON.stringify(value))
    await source({ store }).get(conn)
    expect(s.calls()).toBe(2)
  })

  it('past ttl takes a fresher stored schema another process wrote, instead of 1С', async () => {
    const t = clock()
    const s = stub([edmx(), edmx('Code2')])
    const store = memoryStore()
    const mine = source({ store, ttl: 1000, refreshWindow: 0 })
    const old = await mine.get(conn)
    t.advance(500)
    await source({ store, ttl: 1000 }).refresh(conn) // another process writes a newer one
    t.advance(500)
    expect(await mine.get(conn)).toBe(old)
    await vi.waitFor(() => expect(mine.peek(conn)).not.toBe(old))
    expect(mine.peek(conn)?.index.schemas.Catalog_X?.properties).toHaveProperty('Code2')
    expect(s.calls()).toBe(2)
  })
})

describe('SchemaSource — events', () => {
  it('tells loaded with its reason and origin; an observer that throws breaks nothing', async () => {
    stub()
    const events: SchemaEvent[] = []
    const schemas = source({
      onEvent: (e) => {
        events.push(e)
        throw new Error('observer')
      },
    })
    const schema: Schema = await schemas.get(conn)
    await schemas.refresh(conn)
    expect(events.map((e) => [e.type, 'reason' in e ? e.reason : undefined])).toEqual([
      ['loaded', 'initial'],
      ['loaded', 'refresh'],
    ])
    expect(events[0]).toMatchObject({ from: '1c', schema })
  })
})

describe('SchemaSource — options', () => {
  it.each([
    [{ ttl: -1 }, 'ttl'],
    [{ ttl: Number.NaN }, 'ttl'],
    [{ refreshWindow: Number.POSITIVE_INFINITY }, 'refreshWindow'],
    [{ store: {} }, 'store'],
    [{ store: null }, 'store'],
    [{ onEvent: 'log' }, 'onEvent'],
    [{ timeout: -1 }, 'timeout'],
    [{ retry: true }, 'retry'],
  ])('%j → %s', (opts, argument) => {
    expect(() => new SchemaSource(opts as never)).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', argument }),
    )
  })
})

describe('schemaFingerprint', () => {
  it('is SHA-256 hex, the same for the same schema whatever its key order, and per set', async () => {
    stub()
    const { index, fingerprint } = await source().get(conn)
    expect(fingerprint.index).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.keys(fingerprint.sets).sort()).toEqual(['Catalog_X', 'Catalog_Y'])
    expect(schemaFingerprint(reversed(index) as typeof index)).toEqual(fingerprint)
    expect(Object.isFrozen(fingerprint)).toBe(true)
  })

  it('changes with the schema, and per set only for the set it touches; shape is no part of it', async () => {
    stub([edmx(), edmx('Code2')])
    const schemas = source()
    const a = await schemas.get(conn)
    const b = await schemas.refresh(conn)
    expect(b.fingerprint.index).not.toBe(a.fingerprint.index)
    expect(b.fingerprint.sets.Catalog_X).not.toBe(a.fingerprint.sets.Catalog_X)
    expect(b.fingerprint.sets.Catalog_Y).toBe(a.fingerprint.sets.Catalog_Y)
    const reshaped = { ...structuredClone(a.index), shape: { int64Mode: 'string' as const } }
    expect(schemaFingerprint(reshaped).index).toBe(a.fingerprint.index)
  })
})

/** A deep copy with every object's keys in reverse order. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(value).reverse()) out[k] = reversed((value as Record<string, unknown>)[k])
  return out
}

describe('SchemaSource — review fixes', () => {
  it('drops a rejection of an async onEvent — an unhandled one would fail this run', async () => {
    stub()
    const schemas = source({ onEvent: async () => Promise.reject(new Error('log down')) })
    await expect(schemas.get(conn)).resolves.toBeDefined()
    await settle()
  })

  it('refresh() goes to 1С even while a load that answers from the store is under way', async () => {
    const s = stub([edmx(), edmx('Code2')])
    const store = memoryStore()
    await source({ store }).get(conn) // a stored schema, from 1С (call 1)
    const schemas = source({ store })
    const [fromStore, refreshed] = await Promise.all([schemas.get(conn), schemas.refresh(conn)])
    expect(fromStore.index.schemas.Catalog_X?.properties).toHaveProperty('Code')
    expect(refreshed.index.schemas.Catalog_X?.properties).toHaveProperty('Code2')
    expect(s.calls()).toBe(2)
  })

  it('reads a stored value loaded "in the future" as a miss', async () => {
    const t = clock()
    const s = stub()
    const store = memoryStore()
    t.advance(86_400_000) // the writer's clock a day ahead
    await source({ store }).get(conn)
    t.advance(-86_400_000)
    await source({ store }).get(conn)
    expect(s.calls()).toBe(2)
  })

  it('a store that never answers counts as failed after 10 s, and the load goes to 1С', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const s = stub()
      const events: SchemaEvent[] = []
      const hung: SchemaStore = { get: () => new Promise(() => {}), set: async () => {} }
      const loading = source({ store: hung, onEvent: (e) => events.push(e) }).get(conn)
      await vi.advanceTimersByTimeAsync(10_000)
      vi.useRealTimers()
      await expect(loading).resolves.toBeDefined()
      expect(s.calls()).toBe(1)
      expect(events[0]).toMatchObject({ type: 'store-error', operation: 'get' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a call with another password neither joins a load nor takes its error', async () => {
    const good = `Basic ${Buffer.from('u:p').toString('base64')}`
    server.use(
      http.get('http://example.test/odata/$metadata', ({ request }) =>
        request.headers.get('authorization') === good
          ? HttpResponse.text(edmx(), { headers: { 'Content-Type': 'application/xml' } })
          : HttpResponse.text('no', { status: 401 }),
      ),
    )
    const schemas = source()
    const wrong = { ...conn, auth: { username: 'u', password: 'stale' } }
    const [a, b] = await Promise.allSettled([schemas.get(wrong), schemas.get(conn)])
    expect(a).toMatchObject({ status: 'rejected', reason: { status: 401 } })
    expect(b).toMatchObject({ status: 'fulfilled' })
  })

  it("a failed refresh's error is thrown again only to a call with its password", async () => {
    const t = clock()
    const s = stub([edmx(), 401])
    const schemas = source()
    await schemas.get(conn)
    t.advance(120_000)
    const wrong = { ...conn, auth: { username: 'u', password: 'stale' } }
    await expect(schemas.refresh(wrong)).rejects.toMatchObject({ status: 401 })
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text(edmx('Code2'), { headers: { 'Content-Type': 'application/xml' } }),
      ),
    )
    await expect(schemas.refresh(wrong, { ifOlderThan: 60_000 })).rejects.toMatchObject({ status: 401 })
    const fresh = await schemas.refresh(conn, { ifOlderThan: 60_000 })
    expect(fresh.index.schemas.Catalog_X?.properties).toHaveProperty('Code2')
    expect(s.calls()).toBe(2)
  })

  it('a base whose first load failed: refresh({ ifOlderThan }) within the window throws that error again', async () => {
    const t = clock()
    const s = stub([503, edmx()])
    const schemas = source()
    const failure = await schemas.get(conn).catch((e: unknown) => e)
    expect(failure).toMatchObject({ status: 503 })
    await expect(schemas.refresh(conn, { ifOlderThan: 60_000 })).rejects.toBe(failure)
    expect(s.calls()).toBe(1)
    t.advance(60_000)
    await expect(schemas.refresh(conn, { ifOlderThan: 60_000 })).resolves.toBeDefined()
    expect(s.calls()).toBe(2)
  })

  it('a background load failed with another password does not hold this one past ttl', async () => {
    const t = clock()
    const s = stub([edmx(), 401, edmx('Code2')])
    const schemas = source({ ttl: 1000, refreshWindow: 0 })
    const old = await schemas.get(conn)
    t.advance(1000)
    const schemasWindow = schemas
    expect(await schemasWindow.get({ ...conn, auth: { username: 'u', password: 'stale' } })).toBe(old)
    await vi.waitFor(() => expect(s.calls()).toBe(2))
    expect(await schemas.get(conn)).toBe(old)
    await vi.waitFor(() => expect(schemas.peek(conn)).not.toBe(old))
    expect(s.calls()).toBe(3)
  })

  it('refresh() takes a load that went from the store to 1С with its password — no second download', async () => {
    const s = stub()
    const store = memoryStore() // empty: the get's store read misses, and it goes to 1С
    const schemas = source({ store })
    const [a, b] = await Promise.all([schemas.get(conn), schemas.refresh(conn)])
    expect(b).toBe(a)
    expect(s.calls()).toBe(1)
  })

  it('refuses ifOlderThan: null rather than reading it as 0', async () => {
    await expect(source().refresh(conn, { ifOlderThan: null as never })).rejects.toMatchObject({
      argument: 'ifOlderThan',
    })
  })

  it('freezes the index: one client cannot change what the others read', async () => {
    stub()
    const { index } = await source().get(conn)
    expect(Object.isFrozen(index)).toBe(true)
    expect(Object.isFrozen(index.schemas.Catalog_X?.properties.Code)).toBe(true)
    expect(() => {
      ;(index.schemas as Record<string, unknown>).Catalog_Z = {}
    }).toThrow(TypeError)
  })

  it('downloads with the fetch given — the source’s, or the call’s over it', async () => {
    const calls: string[] = []
    const fake = (name: string) => async (url: string) => {
      calls.push(`${name} ${url}`)
      return new Response(edmx(), { headers: { 'Content-Type': 'application/xml' } })
    }
    const schemas = new SchemaSource({ fetch: fake('source') })
    await schemas.get({ ...conn, baseUrl: 'http://nowhere.test/odata' })
    await schemas.refresh({ ...conn, baseUrl: 'http://nowhere.test/odata' }, { fetch: fake('call') })
    expect(calls).toEqual(['source http://nowhere.test/odata/$metadata', 'call http://nowhere.test/odata/$metadata'])
  })

  it('refuses a fetch that is no function', async () => {
    expect(() => new SchemaSource({ fetch: 'x' as never })).toThrow(expect.objectContaining({ argument: 'fetch' }))
    await expect(source().get(conn, { fetch: 1 as never })).rejects.toMatchObject({ argument: 'fetch' })
  })
})

describe('SchemaSource — Copilot review fixes', () => {
  it('refuses a truncated EDMX with a root and a schema — nothing is cached', async () => {
    const full = edmx()
    stub([full.slice(0, full.indexOf('<EntityType Name="Catalog_Y">'))])
    const schemas = source()
    await expect(schemas.get(conn)).rejects.toMatchObject({ name: 'MetadataError' })
    expect(schemas.peek(conn)).toBeUndefined()
  })

  it("scrubs the request's credentials out of a parse failure, and keeps no unscrubbed cause", async () => {
    const header = `Basic ${Buffer.from('u:p4ssw0rd').toString('base64')}`
    stub([edmx().replace('<Property Name="Code" Type="Edm.String"', `<Property Name="${header}"`)])
    const err = (await source()
      .get({ ...conn, auth: { username: 'u', password: 'p4ssw0rd' } })
      .catch((e: unknown) => e)) as Error
    expect(err).toMatchObject({ name: 'MetadataError' })
    expect(err.message).not.toContain('p4ssw0rd')
    expect(err.message).not.toContain(header)
    expect(err.cause).toBeUndefined()
  })

  it('writes a key in order: a slow older write does not land over a newer one', async () => {
    stub([edmx(), edmx('Code2')])
    const data = new Map<string, string>()
    const release = deferred()
    let n = 0
    const store: SchemaStore = {
      get: async (k) => data.get(k),
      set: async (k, v) => {
        if (n++ === 0) await release.promise // the first write hangs until released
        data.set(k, v)
      },
    }
    const schemas = source({ store })
    const first = schemas.get(conn)
    await settle()
    release.resolve()
    await first
    await schemas.refresh(conn)
    await settle()
    const stored = JSON.parse(data.get(schemaKey(conn)) as string)
    expect(stored.index.schemas.Catalog_X.properties).toHaveProperty('Code2')
  })
})

/**
 * `$metadata` of example.test whose every answer — the i-th the EDMX with field `Code<i>` — waits until the test
 * releases it: `release(i)`; `calls()` counts requests.
 */
function heldStub() {
  const gates: ReturnType<typeof deferred>[] = []
  let n = 0
  let over = false
  // Whatever the test asserted, nothing stays held past it.
  onTestFinished(() => {
    over = true
    for (const gate of gates) gate?.resolve()
  })
  server.use(
    http.get('http://example.test/odata/$metadata', async () => {
      const i = n++
      const gate = deferred()
      gates[i] = gate
      if (!over) await gate.promise
      return HttpResponse.text(edmx(`Code${i}`), { headers: { 'Content-Type': 'application/xml' } })
    }),
  )
  return {
    calls: () => n,
    async release(i: number) {
      await vi.waitFor(() => expect(gates[i]).toBeDefined())
      gates[i]?.resolve()
    },
  }
}

const fields = (schema: Schema) => Object.keys(schema.index.schemas.Catalog_X?.properties ?? {})

describe('SchemaSource.refresh — which load it joins (#384)', () => {
  it('an explicit refresh takes no load that went to 1С before it: it waits that one out and loads anew', async () => {
    const s = heldStub()
    const schemas = source()
    // A load under way before the base changed — a first get here; a background load past ttl alike.
    const before = schemas.get(conn)
    await vi.waitFor(() => expect(s.calls()).toBe(1))
    const refreshed = schemas.refresh(conn)
    await s.release(0)
    expect(fields(await before)).toContain('Code0')
    await s.release(1)
    expect(fields(await refreshed)).toContain('Code1')
    expect(s.calls()).toBe(2)
    expect(schemas.peek(conn)).toBe(await refreshed)
  })

  it('an explicit refresh called after another explicit request left starts its own load after it', async () => {
    const s = heldStub()
    const schemas = source()
    const first = schemas.refresh(conn)
    await vi.waitFor(() => expect(s.calls()).toBe(1))
    // The base may have changed since A's request left: B takes none of it.
    const second = schemas.refresh(conn)
    await s.release(0)
    expect(fields(await first)).toContain('Code0')
    await s.release(1)
    expect(fields(await second)).toContain('Code1')
    expect(s.calls()).toBe(2)
  })

  it('an explicit refresh aborted while it waits out an older load rejects, and starts no load of its own', async () => {
    const s = heldStub()
    const schemas = source()
    const before = schemas.get(conn)
    await vi.waitFor(() => expect(s.calls()).toBe(1))
    const ac = new AbortController()
    const refreshed = schemas.refresh(conn, { signal: ac.signal }).catch((e: unknown) => e)
    const reason = new Error('stop')
    ac.abort(reason)
    expect(await refreshed).toBe(reason)
    await s.release(0)
    await before
    await settle()
    expect(s.calls()).toBe(1)
  })

  it('explicit refreshes called before the request left join it', async () => {
    const s = heldStub()
    const schemas = source()
    const [a, b] = [schemas.refresh(conn), schemas.refresh(conn)]
    await s.release(0)
    expect(await b).toBe(await a)
    expect(s.calls()).toBe(1)
  })

  it('a refresh with ifOlderThan — the self-healing one — joins a load that went before it', async () => {
    const s = heldStub()
    const schemas = source()
    const before = schemas.get(conn)
    await vi.waitFor(() => expect(s.calls()).toBe(1))
    const healing = schemas.refresh(conn, { ifOlderThan: schemas.refreshWindow })
    await s.release(0)
    expect(await healing).toBe(await before)
    expect(s.calls()).toBe(1)
  })

  it("the client's self-healing refresh joins a load that went before it, its refreshWindow of 0 notwithstanding", async () => {
    const s = heldStub()
    const schemas = source({ refreshWindow: 0 })
    const before = schemas.get(conn)
    await vi.waitFor(() => expect(s.calls()).toBe(1))
    const healing = schemas.refresh(conn, selfHealing({ ifOlderThan: schemas.refreshWindow }))
    await s.release(0)
    expect(await healing).toBe(await before)
    expect(s.calls()).toBe(1)
  })

  it('an explicit refresh with ifOlderThan: 0 is one, as with none', async () => {
    const s = heldStub()
    const schemas = source()
    const before = schemas.get(conn)
    await vi.waitFor(() => expect(s.calls()).toBe(1))
    const refreshed = schemas.refresh(conn, { ifOlderThan: 0 })
    await s.release(0)
    await before
    await s.release(1)
    expect(fields(await refreshed)).toContain('Code1')
    expect(s.calls()).toBe(2)
  })

  it('an explicit refresh joins a load that goes to 1С after it was called', async () => {
    const s = heldStub()
    const storeRead = deferred()
    const store: SchemaStore = {
      async get() {
        await storeRead.promise
        return undefined // a miss: the load goes on to 1С
      },
      async set() {},
    }
    const schemas = source({ store })
    // A get reading the store when refresh() is called: it reaches 1С only after the call.
    const reading = schemas.get(conn)
    await settle()
    const refreshed = schemas.refresh(conn)
    storeRead.resolve()
    await s.release(0)
    expect(await refreshed).toBe(await reading)
    expect(s.calls()).toBe(1)
  })
})
