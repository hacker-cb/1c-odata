// #370: a reply of 1С that departs from the schema — a data field it does not declare, a value of another JSON type
// than its field's — refreshes the schema source once and is read again, the same reply; what the refresh does not
// settle is a SchemaMismatchError. #364: an error of a reply's parse quotes none of the credentials sent.

import {
  BasicAuth,
  ConcurrencyError,
  createClient,
  ODataV3Client,
  type ODataV3ClientOptions,
  ParseError,
  SchemaMismatchError,
  type SchemaRefreshedEvent,
  SchemaSource,
} from '@1c-odata/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { testEdmx, testIndex } from '../../fixtures/schema.js'

const conn = {
  baseUrl: 'http://example.test/odata',
  auth: { username: 'user', password: 'pa55word' },
  serverTimezone: 'Europe/Moscow',
}
const G = '1b949f04-b71e-11ec-abb9-00155df1a804'

/**
 * A base whose `$metadata` declares `fields` of `Catalog_X` at each moment — change them to change the base — and
 * whose collection reads answer `rows` (each page of a stream the next entry of `pages` where given).
 */
function base(fields: Record<string, string>, rows: unknown[]) {
  const state = {
    fields,
    rows,
    pages: undefined as unknown[][] | undefined,
    loads: 0,
    metadataFails: false,
    reads: 0,
  }
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/$metadata')) {
      state.loads++
      if (state.metadataFails) return new Response('down', { status: 503 })
      return new Response(testEdmx({ sets: { Catalog_X: state.fields } }), {
        headers: { 'content-type': 'application/xml' },
      })
    }
    state.reads++
    const value = state.pages !== undefined ? (state.pages.shift() ?? []) : state.rows
    return new Response(JSON.stringify({ 'odata.metadata': 'm', value }), {
      headers: { 'content-type': 'application/json' },
    })
  })
  return { state, fetch }
}

/**
 * Hold every later `$metadata` download of `fetch` until the test ends — released then whatever it asserted, so a
 * failing test leaves no download waiting.
 */
function holdMetadata(fetch: ReturnType<typeof vi.fn>): void {
  let release = () => {}
  const held = new Promise<void>((r) => {
    release = r
  })
  onTestFinished(() => release())
  const real = fetch.getMockImplementation() as (u: string, i?: RequestInit) => Promise<Response>
  fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/$metadata')) await held
    return real(url, init)
  })
}

describe('a reply carrying a field the schema does not declare (#370)', () => {
  it('refreshes the schema once, reads the same reply again, and tells schemaRefreshed with cause response', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Ref_Key: G, Новое: '2026-01-01T00:00:00' }])
    const source = new SchemaSource({ fetch, refreshWindow: 0 })
    const events: SchemaRefreshedEvent[] = []
    const client = await createClient(conn, {
      schemaSource: source,
      fetch,
      hooks: { schemaRefreshed: (e) => void events.push(e) },
    })
    const old = client.schema
    // The base gained a field: its reply carries it before the client's schema does.
    state.fields = { Ref_Key: 'Edm.Guid', Новое: 'Edm.DateTime' }
    const { value } = await client.query<Record<string, unknown>>('Catalog_X').get()
    expect(String(value[0]?.Новое)).toBe('2026-01-01T00:00:00') // read by the new schema: a OneCDateTime
    expect(state.loads).toBe(2)
    expect(state.reads).toBe(1) // the same reply, no second request
    expect(client.schema).not.toBe(old)
    await new Promise((r) => setTimeout(r, 0))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ cause: 'response', entitySet: 'Catalog_X', fields: ['value[0].Новое'] })
  })

  it('a field the refreshed schema still lacks is a SchemaMismatchError with the set, the fields and a fingerprint', async () => {
    const { fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Ref_Key: G, Нет: 1 }])
    const source = new SchemaSource({ fetch, refreshWindow: 0 })
    const client = await createClient(conn, { schemaSource: source, fetch })
    const e = await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e).toBeInstanceOf(ParseError)
    const m = e as SchemaMismatchError
    expect(m.entitySet).toBe('Catalog_X')
    expect(m.fields).toEqual(['value[0].Нет'])
    expect(m.fingerprint).toBe(client.schema.fingerprint.index)
    expect(m.message).toMatch(/value\[0\]\.Нет/)
  })

  it('refreshes no more than once per refreshWindow: a second such reply fails at once, with no download', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Ref_Key: G, Нет: 1 }])
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    await client
      .query('Catalog_X')
      .get()
      .catch(() => undefined)
    const loads = state.loads
    await expect(client.query('Catalog_X').get()).rejects.toThrow(SchemaMismatchError)
    expect(state.loads).toBe(loads)
  })

  it('a failed refresh is the cause of the SchemaMismatchError', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Ref_Key: G, Нет: 1 }])
    const source = new SchemaSource({ fetch, retry: false, refreshWindow: 0 })
    const client = await createClient(conn, { schemaSource: source, fetch })
    state.metadataFails = true
    const e = (await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as SchemaMismatchError
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.cause).toBeInstanceOf(Error)
    expect(e.message).toMatch(/refreshing the schema failed/)
  })

  it('a value of another JSON type than its field’s is read as a field outside the schema', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Флаг: 'Edm.Boolean' }, [{ Ref_Key: G, Флаг: 'да' }])
    const source = new SchemaSource({ fetch, refreshWindow: 0 })
    const client = await createClient(conn, { schemaSource: source, fetch })
    // The base changed the field's type to a string.
    state.fields = { Ref_Key: 'Edm.Guid', Флаг: 'Edm.String' }
    const { value } = await client.query<Record<string, unknown>>('Catalog_X').get()
    expect(value[0]?.Флаг).toBe('да')
  })

  it('a client given its index alone fails at once — it has no source to refresh', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ value: [{ Ref_Key: G, Нет: 1 }] }), {
          headers: { 'content-type': 'application/json' },
        }),
    )
    const client = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid' } } }),
      fetch,
    })
    const e = await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect((e as SchemaMismatchError).message).toMatch(/no schema source to refresh/)
    expect((e as SchemaMismatchError).cause).toBeUndefined()
  })

  it('protocol keys and presentation fields are no data fields outside the schema', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Владелец: 'Edm.String', Владелец_Type: 'Edm.String' }, [
      {
        Ref_Key: G,
        'odata.etag': 'x',
        'Владелец@odata.type': 'y',
        Presentation: 'Элемент',
        Владелец____Presentation: 'Владелец 1',
      },
    ])
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    const { value } = await client.query<Record<string, unknown>>('Catalog_X').get()
    expect(value[0]).toMatchObject({ Presentation: 'Элемент', Владелец____Presentation: 'Владелец 1' })
    expect(state.loads).toBe(1)
    // A presentation is a string: another JSON type departs from the schema.
    state.rows = [{ Ref_Key: G, Presentation: 5 }]
    await expect(client.query('Catalog_X').get()).rejects.toThrow(SchemaMismatchError)
    // `<P>____Presentation` of a field the schema does not declare is a field outside it.
    state.rows = [{ Ref_Key: G, Нет____Presentation: 'x' }]
    await expect(client.query('Catalog_X').get()).rejects.toThrow(/Нет____Presentation/)
  })
})

describe('stream() over a reply that departs from the schema (#370)', () => {
  it('goes on by the refreshed schema from the page that asked for it', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [])
    const source = new SchemaSource({ fetch, refreshWindow: 0 })
    const client = await createClient(conn, { schemaSource: source, fetch })
    state.fields = { Ref_Key: 'Edm.Guid', Новое: 'Edm.String' }
    state.pages = [[{ Ref_Key: G }], [{ Ref_Key: G, Новое: 'a' }], [{ Ref_Key: G, Новое: 'b' }], []]
    const got: unknown[] = []
    for await (const row of client.query<Record<string, unknown>>('Catalog_X').stream({ pageSize: 1 })) got.push(row)
    expect(got).toEqual([{ Ref_Key: G }, { Ref_Key: G, Новое: 'a' }, { Ref_Key: G, Новое: 'b' }])
    expect(state.loads).toBe(2)
  })

  it('ends with a SchemaMismatchError carrying the page offset, the pages before it handed out', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [])
    const source = new SchemaSource({ fetch, refreshWindow: 0 })
    const client = await createClient(conn, { schemaSource: source, fetch })
    state.pages = [[{ Ref_Key: G }], [{ Ref_Key: G }], [{ Ref_Key: G, Нет: 1 }]]
    const got: unknown[] = []
    const e = await (async () => {
      try {
        for await (const row of client.query('Catalog_X').skip(10).stream({ pageSize: 1 })) got.push(row)
      } catch (err) {
        return err
      }
      return undefined
    })()
    expect(got).toHaveLength(2)
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect((e as SchemaMismatchError).offset).toBe(12)
  })
})

describe('an error of a reply’s parse quotes none of the credentials sent (#364)', () => {
  it('scrubs an odata.error envelope a proxy passed on with a 200', async () => {
    const echo = `Authorization: Basic ${Buffer.from('user:pa55word').toString('base64')} user:pa55word pa55word`
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ 'odata.error': { code: '1', message: { value: echo } } }), {
          headers: { 'content-type': 'application/json' },
        }),
    )
    const client = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid' } } }),
      fetch,
    })
    for (const call of [
      () => client.query('Catalog_X').get(),
      () => client.entity('Catalog_X', G).get(),
      () => client.entity('Catalog_X', G).delete(),
    ]) {
      const e = (await call().catch((err: unknown) => err)) as Error
      expect(e).toBeInstanceOf(ParseError)
      expect(e.message).toContain('[redacted]')
      expect(e.message).not.toContain('pa55word')
      expect(e.message).not.toContain(Buffer.from('user:pa55word').toString('base64'))
    }
  })

  it('scrubs a SchemaMismatchError naming a field the reply echoed', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ value: [{ Ref_Key: G, 'user:pa55word': 1 }] }), {
          headers: { 'content-type': 'application/json' },
        }),
    )
    const client = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid' } } }),
      fetch,
    })
    const e = (await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as Error
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.message).not.toContain('pa55word')
  })
})

/** A base whose `$metadata` declares `fields` of `Catalog_X`, and which answers every other request with `reply`. */
function entityBase(fields: Record<string, string>, reply: unknown) {
  const state = { fields, reply, loads: 0, requests: [] as string[] }
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/$metadata')) {
      state.loads++
      return new Response(testEdmx({ sets: { Catalog_X: state.fields } }), {
        headers: { 'content-type': 'application/xml' },
      })
    }
    state.requests.push(`${init?.method ?? 'GET'} ${url}`)
    return new Response(JSON.stringify(state.reply), {
      status: init?.method === 'POST' ? 201 : 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  return { state, fetch }
}

describe('the reply of a write 1С accepted, not read (#370)', () => {
  const indexAlone = (fetch: NonNullable<ODataV3ClientOptions['fetch']>, fields: Record<string, string>) =>
    new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: fields } }),
      fetch,
    })

  it('create(): a SchemaMismatchError with written: true and the Ref_Key the reply names', async () => {
    const { fetch } = entityBase({}, { Ref_Key: G, Нет: 1 })
    const client = indexAlone(fetch, { Ref_Key: 'Edm.Guid', Code: 'Edm.String' })
    const e = (await client
      .entity('Catalog_X')
      .create({ Code: '1' })
      .catch((err: unknown) => err)) as SchemaMismatchError
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.written).toBe(true)
    expect(e.entityKey).toBe(G)
    expect(e.fields).toEqual(['Нет'])
    expect(e.message).toMatch(
      /the write was made.*do not repeat it.*read the entity again by its key.*after refreshing/,
    )
  })

  it('patch(): any ParseError of its reply — a strict number among them — is written: true with the call’s key', async () => {
    // An `Edm.Decimal` past what a number holds, read with decimalMode 'number': a plain ParseError (#368).
    const { fetch } = entityBase({}, { Ref_Key: G, Сумма: '12345678901234567.89' })
    const client = indexAlone(fetch, { Ref_Key: 'Edm.Guid', Сумма: 'Edm.Decimal' })
    const e = (await client
      .entity('Catalog_X', G)
      .patch({})
      .catch((err: unknown) => err)) as ParseError
    expect(e).toBeInstanceOf(ParseError)
    expect(e).not.toBeInstanceOf(SchemaMismatchError)
    expect(e.written).toBe(true)
    expect(e.entityKey).toBe(G)
    expect(e.message).toMatch(/does not survive a number.*the write was made/)
  })

  it('a read is written: false, with no key', async () => {
    const { fetch } = entityBase({}, { Ref_Key: G, Нет: 1 })
    const client = indexAlone(fetch, { Ref_Key: 'Edm.Guid' })
    const e = (await client
      .entity('Catalog_X', G)
      .get()
      .catch((err: unknown) => err)) as SchemaMismatchError
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.written).toBe(false)
    expect(e.entityKey).toBeUndefined()
  })

  it('an odata.error envelope a 200 carried is 1С refusing the write: written: false', async () => {
    const { fetch } = entityBase({}, { 'odata.error': { code: '15', message: { value: 'Ошибка записи' } } })
    const client = indexAlone(fetch, { Ref_Key: 'Edm.Guid', Code: 'Edm.String' })
    const e = (await client
      .entity('Catalog_X')
      .create({ Code: '1' })
      .catch((err: unknown) => err)) as ParseError
    expect(e).toBeInstanceOf(ParseError)
    expect(e.written).toBe(false)
    expect(e.message).not.toMatch(/the write was made/)
  })

  it('a composite key holding a bigint is the entityKey, shown in the message', async () => {
    const { fetch } = entityBase({}, { Номер: '5', Имя: 'a', Нет: 1 })
    const client = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { InformationRegister_R: { Номер: 'Edm.Int64', Имя: 'Edm.String' } } }),
      fetch,
    })
    const key = { Номер: 5n, Имя: 'a' }
    const e = (await client
      .entity('InformationRegister_R', key)
      .put({ Номер: 5n, Имя: 'a' })
      .catch((err: unknown) => err)) as SchemaMismatchError
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.written).toBe(true)
    expect(e.entityKey).toEqual(key)
    expect(e.message).toContain('{"Номер":"5","Имя":"a"}')
  })

  it('create() aborted while the refresh runs: written: true, the abort its cause', async () => {
    const { state, fetch } = entityBase(
      { Ref_Key: 'Edm.Guid', Code: 'Edm.String' },
      { Ref_Key: G, Code: '1', Новое: 'a' },
    )
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    holdMetadata(fetch)
    const ac = new AbortController()
    const call = client
      .entity('Catalog_X')
      .create({ Code: '1' }, { signal: ac.signal })
      .catch((err: unknown) => err)
    // The entity was made, its reply read, and the refresh is under way — its download held.
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([u]) => u.endsWith('/$metadata'))).toHaveLength(2))
    expect(state.requests).toHaveLength(1)
    const reason = new Error('stop')
    ac.abort(reason)
    const e = (await call) as SchemaMismatchError
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.written).toBe(true)
    expect(e.entityKey).toBe(G)
    expect(e.cause).toBe(reason)
    expect(e.message).toMatch(/aborted while the schema refreshed.*the write was made/)
  })

  it('patch() aborted while a value of another form is refreshed for: written: true, the abort its cause', async () => {
    const { fetch } = entityBase({ Ref_Key: 'Edm.Guid', Код: 'Edm.Guid' }, { Ref_Key: G, Код: 'А-1' })
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    holdMetadata(fetch)
    const ac = new AbortController()
    const call = client
      .entity('Catalog_X', G)
      .patch({}, { signal: ac.signal })
      .catch((err: unknown) => err)
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([u]) => u.endsWith('/$metadata'))).toHaveLength(2))
    const reason = new Error('stop')
    ac.abort(reason)
    const e = (await call) as ParseError
    expect(e).toBeInstanceOf(ParseError)
    expect(e.written).toBe(true)
    expect(e.entityKey).toBe(G)
    expect(e.cause).toBe(reason)
    expect(e.message).toMatch(/Код.*aborted while the schema refreshed/)
  })

  it('an abort reason whose properties throw still leaves written: true', async () => {
    const { fetch } = entityBase({ Ref_Key: 'Edm.Guid', Code: 'Edm.String' }, { Ref_Key: G, Code: '1', Новое: 'a' })
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    holdMetadata(fetch)
    const ac = new AbortController()
    const call = client
      .entity('Catalog_X')
      .create({ Code: '1' }, { signal: ac.signal })
      .catch((err: unknown) => err)
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([u]) => u.endsWith('/$metadata'))).toHaveLength(2))
    const reason = new Error('stop')
    Object.defineProperty(reason, 'message', {
      get() {
        throw new Error('getter')
      },
    })
    ac.abort(reason)
    const e = (await call) as SchemaMismatchError
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.written).toBe(true)
  })

  it('create() of a set with no Ref_Key names no key', async () => {
    const { fetch } = entityBase({}, { Code: 1 })
    const client = indexAlone(fetch, { Code: 'Edm.String' })
    const e = (await client
      .entity('Catalog_X')
      .create({ Code: '1' })
      .catch((err: unknown) => err)) as SchemaMismatchError
    expect(e.written).toBe(true)
    expect(e.entityKey).toBeUndefined()
  })
})

describe('what departs from the schema, and what is only corrupt (#370)', () => {
  it('a GUID field of another form the refresh does not settle is corrupt — a ParseError, no SchemaMismatchError', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Ref_Key: 'not-a-guid' }])
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    const e = await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(ParseError)
    expect(e).not.toBeInstanceOf(SchemaMismatchError)
    expect((e as Error).message).toMatch(/Ref_Key: expected a value of Edm\.Guid/)
    expect(state.loads).toBe(2)
  })

  it('a GUID field turned a string is read by the refreshed schema', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Код: 'Edm.Guid' }, [{ Ref_Key: G, Код: 'А-1' }])
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    state.fields = { Ref_Key: 'Edm.Guid', Код: 'Edm.String' }
    const { value } = await client.query<Record<string, unknown>>('Catalog_X').get()
    expect(value[0]?.Код).toBe('А-1')
  })

  it('reads the same whichever comes first — a changed field or a new one', async () => {
    for (const row of [
      { Ref_Key: G, Дата: 'вчера', Новое: 'a' },
      { Ref_Key: G, Новое: 'a', Дата: 'вчера' },
    ]) {
      const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Дата: 'Edm.DateTime' }, [row])
      const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
      state.fields = { Ref_Key: 'Edm.Guid', Дата: 'Edm.String', Новое: 'Edm.String' }
      const { value } = await client.query<Record<string, unknown>>('Catalog_X').get()
      expect(value[0]).toEqual({ Ref_Key: G, Дата: 'вчера', Новое: 'a' })
    }
  })

  it('a call aborted while the refresh runs fails with its abort, not a SchemaMismatchError', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Ref_Key: G, Новое: 'a' }])
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    holdMetadata(fetch)
    const ac = new AbortController()
    const call = client
      .query('Catalog_X')
      .get({ signal: ac.signal })
      .catch((err: unknown) => err)
    // The reply was read and the refresh is under way — its download held.
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([u]) => u.endsWith('/$metadata'))).toHaveLength(2))
    expect(state.reads).toBe(1)
    const reason = new Error('stop')
    ac.abort(reason)
    expect(await call).toBe(reason)
  })

  it('a date-time field sent as another JSON type is the schema departing: refreshed', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Дата: 'Edm.DateTime' }, [{ Ref_Key: G, Дата: 5 }])
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    state.fields = { Ref_Key: 'Edm.Guid', Дата: 'Edm.Int32' }
    const { value } = await client.query<Record<string, unknown>>('Catalog_X').get()
    expect(value[0]?.Дата).toBe(5)
  })

  it('an error past a field outside the schema is read again by the refreshed one', async () => {
    // `Новое` is new; `Ref_Key` is corrupt: the reply asks for the refresh, and the corrupt value is its own error.
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Новое: 'a', Ref_Key: 'zzz' }])
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    state.fields = { Ref_Key: 'Edm.Guid', Новое: 'Edm.String' }
    const e = await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)
    expect(state.loads).toBe(2)
    expect(e).toBeInstanceOf(ParseError)
    expect(e).not.toBeInstanceOf(SchemaMismatchError)
    expect((e as Error).message).toMatch(/Ref_Key/)
  })

  it('a refreshed schema that no longer holds the set is a SchemaMismatchError, its error the cause', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' }, [{ Ref_Key: G, Нет: 1 }])
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    const real = fetch.getMockImplementation()
    fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/$metadata')) return (real as (u: string, i?: RequestInit) => Promise<Response>)(url, init)
      state.loads++
      return new Response(testEdmx({ sets: { Catalog_Y: { Ref_Key: 'Edm.Guid' } } }), {
        headers: { 'content-type': 'application/xml' },
      })
    })
    const e = (await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as SchemaMismatchError
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.cause).toBeInstanceOf(Error)
    expect(e.message).toMatch(/the refreshed schema does not read it either/)
  })

  it('a presentation of a navigation is one, and null is a presentation’s value too', async () => {
    const edmxFields = { Ref_Key: 'Edm.Guid', Владелец_Key: 'Edm.Guid' }
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('/$metadata')
        ? new Response(
            testEdmx({
              sets: {
                Catalog_X: { properties: edmxFields, navigation: { Владелец: 'Catalog_Y' } },
                Catalog_Y: { Ref_Key: 'Edm.Guid' },
              },
            }),
            { headers: { 'content-type': 'application/xml' } },
          )
        : new Response(
            JSON.stringify({
              value: [
                {
                  Ref_Key: G,
                  Владелец____Presentation: 'Иван',
                  Presentation: null,
                  Владелец_Key____Presentation: null,
                },
              ],
            }),
            { headers: { 'content-type': 'application/json' } },
          ),
    )
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch }), fetch })
    const { value } = await client.query<Record<string, unknown>>('Catalog_X').get()
    expect(value[0]).toMatchObject({ Владелец____Presentation: 'Иван', Presentation: null })
  })
})

describe('expectVersion over a reply that departs from the schema (#370)', () => {
  it('is a SchemaMismatchError, and the write is not sent', async () => {
    const { state, fetch } = entityBase({}, { DataVersion: 'v1', Нет: 1 })
    const client = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid', DataVersion: 'Edm.String' } } }),
      fetch,
    })
    const e = await client
      .entity('Catalog_X', G)
      .patch({}, { expectVersion: 'v1' })
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(state.requests.filter((r) => r.startsWith('PATCH'))).toHaveLength(0)
  })
})

describe('credentials in what a reply’s parse reports (#364)', () => {
  const echoed = (reply: unknown) =>
    new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid', Дата: 'Edm.DateTime' } } }),
      fetch: vi.fn(
        async () => new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } }),
      ),
    })

  it('scrubs the fields of a SchemaMismatchError', async () => {
    const e = (await echoed({ value: [{ Ref_Key: G, pa55word: 1 }] })
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as SchemaMismatchError
    expect(e.fields.join()).not.toContain('pa55word')
  })

  it('drops a cause whose received value quotes them', async () => {
    // Past what the cause's message quotes of the value: only its `received` holds the password.
    const e = (await echoed({ value: [{ Ref_Key: G, Дата: `${'x'.repeat(100)}pa55word` }] })
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as ParseError
    expect(e).toBeInstanceOf(ParseError)
    expect(e.message).not.toContain('pa55word')
    expect(JSON.stringify((e.cause as { received?: unknown } | undefined)?.received ?? '')).not.toContain('pa55word')
  })

  it('scrubs a value a message quotes before it is cut', async () => {
    const e = (await echoed({ value: [{ Ref_Key: `${'x'.repeat(45)}pa55word` }] })
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as ParseError
    expect(e).toBeInstanceOf(ParseError)
    expect(e.message).not.toMatch(/pa5/)
  })

  it('scrubs a decimal text a precision error quotes before it is cut', async () => {
    // A password of digits is a decimal text too.
    const numeric = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth({ username: 'user', password: '98765432109876' }),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid', Сумма: 'Edm.Decimal' } } }),
      fetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ value: [{ Ref_Key: G, Сумма: `1.${'0'.repeat(50)}98765432109876` }] }), {
            headers: { 'content-type': 'application/json' },
          }),
      ),
    })
    const e = (await numeric
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as ParseError
    expect(e.message).toMatch(/does not survive a number/)
    expect(e.message).not.toMatch(/987654/)
  })

  it("scrubs a number's text a message quotes before it is cut", async () => {
    // A long number is read with its text (the slow path); a password of digits stands in it past the cut.
    const body = `{"value":[{"Ref_Key":1.${'0'.repeat(45)}98765432109876}]}`
    const numeric = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth({ username: 'user', password: '98765432109876' }),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid' } } }),
      fetch: vi.fn(async () => new Response(body, { headers: { 'content-type': 'application/json' } })),
    })
    const e = (await numeric
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as ParseError
    expect(e).toBeInstanceOf(ParseError)
    expect(e.message).toMatch(/got number 1\.0+/)
    expect(e.message).not.toMatch(/987/)
  })

  const digits = (reply: string) =>
    new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth({ username: 'user', password: '98765432109876543210' }),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid', Имя: 'Edm.String' } } }),
      fetch: vi.fn(async () => new Response(reply, { headers: { 'content-type': 'application/json' } })),
    })
  const failed = async (client: ODataV3Client) =>
    (await client
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as ParseError

  it('quotes a number of another type by its text, scrubbed — not by a value that lost its digits', async () => {
    const e = await failed(
      digits('{"value":[{"Ref_Key":"1b949f04-b71e-11ec-abb9-00155df1a804","Имя":98765432109876543210}]}'),
    )
    expect(e).toBeInstanceOf(ParseError)
    expect(e.message).toMatch(/Имя/)
    expect(e.message).not.toMatch(/98765/)
  })

  it('scrubs a short number of another type, read as a plain number', async () => {
    const short = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth({ username: 'user', password: '1234' }),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid', Имя: 'Edm.String' } } }),
      fetch: vi.fn(
        async () =>
          new Response(`{"value":[{"Ref_Key":"${G}","Имя":1234}]}`, {
            headers: { 'content-type': 'application/json' },
          }),
      ),
    })
    const e = await failed(short)
    expect(e.message).toMatch(/Имя/)
    expect(e.message).not.toMatch(/1234/)
  })

  it('scrubs an odata.error code sent as a long number by its text', async () => {
    const e = await failed(digits('{"odata.error":{"code":98765432109876543210,"message":{"value":"x"}}}'))
    expect(e.message).toMatch(/odata\.error envelope/)
    expect(e.message).not.toMatch(/98765/)
  })

  it('keeps no JSON parser error quoting the body as the cause of a reply read with credentials', async () => {
    const e = await failed(digits('{"value":[{"Ref_Key":"98765432109876543210" oops}]}'))
    expect(e.message).toBe('Invalid JSON in response body')
    expect(e.cause).toBeUndefined()
  })

  it('quotes a refused odata.count by the text it was sent as', async () => {
    const e = await failed(digits('{"odata.count":-98765432109876543210.0,"value":[]}'))
    expect(e.message).toMatch(/odata\.count/)
    expect(e.message).not.toMatch(/98765/)
  })

  it('scrubs the DataVersion an expectVersion check quotes', async () => {
    const header = `Basic ${Buffer.from('user:pa55word').toString('base64')}`
    const client = new ODataV3Client({
      baseUrl: conn.baseUrl,
      auth: BasicAuth(conn.auth),
      serverTimezone: conn.serverTimezone,
      metadataIndex: testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid', DataVersion: 'Edm.String' } } }),
      fetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ DataVersion: header }), { headers: { 'content-type': 'application/json' } }),
      ),
    })
    const e = (await client
      .entity('Catalog_X', G)
      .patch({}, { expectVersion: 'v1' })
      .catch((err: unknown) => err)) as ConcurrencyError
    expect(e).toBeInstanceOf(ConcurrencyError)
    expect(e.message).not.toContain('pa55word')
    expect(e.message).not.toContain(header)
    expect(e.actualVersion).not.toContain(header.slice(6))
  })

  it('scrubs an odata.error message before it is cut', async () => {
    const message = `${'x'.repeat(996)}pa55word`
    const e = (await echoed({ 'odata.error': { code: '1', message: { value: message } } })
      .query('Catalog_X')
      .get()
      .catch((err: unknown) => err)) as ParseError
    // Scrubbed first, then cut: the cut falls inside the mark, never inside the password.
    expect(e.message).not.toMatch(/pa5/)
    expect(e.message).toContain(`${'x'.repeat(996)}[red…`)
  })
})
