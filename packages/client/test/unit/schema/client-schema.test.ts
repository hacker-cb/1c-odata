// #369: a client of `createClient` reads its `SchemaSource`'s current snapshot at each call — `client.schema`, a
// new snapshot from the next call on, `hooks.schemaRefreshed` once per change; a client given its index alone
// keeps it.

import {
  BasicAuth,
  createClient,
  InvalidArgumentError,
  ODataV3Client,
  type SchemaRefreshedEvent,
  SchemaSource,
  UnknownSchemaNameError,
} from '@1c-odata/client'
import { schemaKey } from '@1c-odata/client/internal'
import { describe, expect, it, vi } from 'vitest'
import { TEST_INDEX, testEdmx } from '../../fixtures/schema.js'

const conn = {
  baseUrl: 'http://example.test/odata',
  auth: { username: 'u', password: 'p' },
  serverTimezone: 'Europe/Moscow',
}

/**
 * A base whose `$metadata` is `fields` of `Catalog_X` at each moment — change them to change the base — and whose
 * collections answer empty; `loads` counts the `$metadata` downloads, `sent` the other requests.
 */
function base(fields: Record<string, string>) {
  const state = {
    fields: fields as Record<string, string> | null,
    loads: 0,
    sent: [] as string[],
    /** Run while a collection request is under way, before its reply. */
    during: undefined as (() => Promise<unknown>) | undefined,
  }
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/$metadata')) {
      state.loads++
      const sets = state.fields === null ? { Catalog_Other: { Ref_Key: 'Edm.Guid' } } : { Catalog_X: state.fields }
      return new Response(testEdmx({ sets }), { headers: { 'content-type': 'application/xml' } })
    }
    state.sent.push(url)
    await state.during?.()
    return new Response(JSON.stringify({ 'odata.metadata': 'm', value: [] }), {
      headers: { 'content-type': 'application/json' },
    })
  })
  return { state, fetch }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('client.schema — bound to its SchemaSource', () => {
  it('is the source’s snapshot, its index the client’s', async () => {
    const { fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    expect(client.schema).toBe(source.peek(conn))
    expect(client.metadataIndex).toBe(client.schema.index)
    expect(client.schema.key).toBe(schemaKey(conn))
    expect(client.schema.fingerprint.index).toMatch(/^[0-9a-f]{64}$/)
  })

  it('a refresh() of the source reaches the client at its next call, and schemaRefreshed is told once', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    const events: SchemaRefreshedEvent[] = []
    const client = await createClient(conn, {
      schemaSource: source,
      fetch,
      hooks: { schemaRefreshed: (e) => void events.push(e) },
    })
    const old = client.schema
    // A field the schema does not hold yet: refused, without refreshing the schema.
    await expect(client.query('Catalog_X').select('Name').get()).rejects.toThrow(UnknownSchemaNameError)
    expect(state.loads).toBe(1)

    state.fields = { Ref_Key: 'Edm.Guid', Name: 'Edm.String' }
    const fresh = await source.refresh(conn)
    expect(events).toEqual([])
    await client.query('Catalog_X').select('Name').get()
    expect(client.schema).toBe(fresh)
    expect(state.sent).toHaveLength(1)
    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ key: schemaKey(conn), previous: old, current: fresh, cause: 'source' })
    expect(events[0]?.previous.fingerprint.index).not.toBe(events[0]?.current.fingerprint.index)
    // Once per change: the next calls read the same snapshot.
    await client.query('Catalog_X').get()
    void client.schema
    expect(events).toHaveLength(1)
  })

  it('each client of the source is told for itself', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    const a = vi.fn()
    const b = vi.fn()
    const one = await createClient(conn, { schemaSource: source, fetch, hooks: { schemaRefreshed: a } })
    const two = await createClient(conn, { schemaSource: source, fetch, hooks: { schemaRefreshed: b } })
    state.fields = { Ref_Key: 'Edm.Guid', Name: 'Edm.String' }
    await source.refresh(conn)
    void one.schema
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).not.toHaveBeenCalled()
    void two.schema
    expect(b).toHaveBeenCalledTimes(1)
  })

  it('a hook that throws or rejects does not break the call, and is not waited for', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    for (const schemaRefreshed of [
      () => {
        throw new Error('hook')
      },
      () => Promise.reject(new Error('hook')),
      () => new Promise<void>(() => {}),
    ]) {
      const client = await createClient(conn, { schemaSource: source, fetch, hooks: { schemaRefreshed } })
      state.fields = { ...state.fields, [`F${state.loads}`]: 'Edm.String' }
      await source.refresh(conn)
      await expect(client.query('Catalog_X').get()).resolves.toMatchObject({ value: [] })
    }
  })

  it('past ttl a call starts the source’s background load, and the next call reads its snapshot', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch, ttl: 0, refreshWindow: 0 })
    expect(source.ttl).toBe(0)
    const client = await createClient(conn, { schemaSource: source, fetch })
    const old = client.schema
    expect(state.loads).toBe(1)
    await client.query('Catalog_X').get()
    await vi.waitFor(() => expect(state.loads).toBe(2))
    await flush()
    expect(client.schema).not.toBe(old)
    expect(client.schema).toBe(source.peek(conn))
  })

  it('past ttl within the window, the client asks its source once per window, not at every read', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch, ttl: 0 })
    const get = vi.spyOn(source, 'get')
    const client = await createClient(conn, { schemaSource: source, fetch })
    get.mockClear()
    for (let i = 0; i < 5; i++) await client.query('Catalog_X').get()
    expect(get).toHaveBeenCalledTimes(1)
    await flush()
    // The source's own window (60 s from the first load) holds that one too: nothing loaded.
    expect(state.loads).toBe(1)
  })

  it('the background load goes with the client’s fetch, not past it', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    // The source has no fetch of its own: a load it starts by itself would take globalThis.fetch.
    const source = new SchemaSource({ ttl: 0, refreshWindow: 0 })
    const global = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('not this fetch'))
    try {
      const client = await createClient(conn, { schemaSource: source, fetch })
      await client.query('Catalog_X').get()
      await vi.waitFor(() => expect(state.loads).toBe(2))
      expect(global).not.toHaveBeenCalled()
    } finally {
      global.mockRestore()
    }
  })

  it('a call is built and its reply read by one snapshot, a refresh landing meanwhile notwithstanding', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    const old = client.schema
    // While the request is under way the base loses the set, and the source takes that schema.
    state.during = async () => {
      state.during = undefined
      state.fields = null
      await source.refresh(conn)
    }
    await expect(client.query('Catalog_X').get()).resolves.toMatchObject({ value: [] })
    expect(source.peek(conn)).not.toBe(old)
    // The next call reads by the new one: the set is gone.
    await expect(client.query('Catalog_X').get()).rejects.toThrow(UnknownSchemaNameError)
  })

  it('writeStream with expectVersion writes to the key its check read, a refresh during the check notwithstanding (#404)', async () => {
    // A composite key `Поле`, `Edm.Int64` — then `Edm.String` once the check is under way.
    // The refreshed schema also lacks `Файл_Type`: the body, checked and serialized before the check, goes as it was.
    const spec = (type: string, storage: Record<string, string>) => ({
      sets: {
        Catalog_K: {
          properties: { Поле: type, DataVersion: 'Edm.String', Файл_Base64Data: 'Edm.String', ...storage },
          key: ['Поле'],
        },
      },
    })
    let current = spec('Edm.Int64', { Файл_Type: 'Edm.String' })
    const sent: string[] = []
    let body: unknown
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/$metadata')) {
        return new Response(testEdmx(current), { headers: { 'content-type': 'application/xml' } })
      }
      sent.push(`${init?.method ?? 'GET'} ${decodeURIComponent(url)}`)
      if ((init?.method ?? 'GET') === 'GET') {
        current = spec('Edm.String', {})
        await source.refresh(conn)
        return new Response(JSON.stringify({ DataVersion: 'v1' }), { headers: { 'content-type': 'application/json' } })
      }
      body = JSON.parse(String(init?.body))
      return new Response(null, { status: 204 })
    })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    await client
      .entity('Catalog_K', { Поле: 123 })
      .writeStream('Файл', { contentType: 'text/plain', base64Data: 'QQ==' }, { expectVersion: 'v1' })
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatch(/^GET .*Catalog_K\(Поле=123\)/)
    expect(sent[1]).toMatch(/^PATCH .*Catalog_K\(Поле=123\)/)
    expect(body).toEqual({ Файл_Type: 'text/plain', Файл_Base64Data: 'QQ==' })
    // The refresh landed: the next call reads by it.
    expect(client.schema.index.schemas.Catalog_K?.properties.Поле?.type).toBe('Edm.String')
  })

  it('a filter built by an older schema whose field the new one types otherwise is refused — built again, it goes', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Ссылка: 'Edm.String' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    const id = '818ed18b-76c9-11e4-8918-003048663bbb'
    const q = client.query<{ Ссылка: string }>('Catalog_X').filter((f) => f.Ссылка.eq(id))
    state.fields = { Ref_Key: 'Edm.Guid', Ссылка: 'Edm.Guid' }
    await source.refresh(conn)
    const e = await q.get().catch((err: unknown) => err)
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect(e).toMatchObject({ argument: 'filter', received: 'Ссылка' })
    expect(state.sent).toEqual([])
    await client
      .query<{ Ссылка: string }>('Catalog_X')
      .filter((f) => f.Ссылка.eq(id))
      .get()
    expect(decodeURIComponent(state.sent[0] ?? '')).toContain(`Ссылка eq guid'${id}'`)
  })

  it('a stream reads every page by the schema it started with', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Name: 'Edm.String' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    let page = 0
    fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/$metadata')) {
        state.loads++
        return new Response(testEdmx({ sets: { Catalog_X: state.fields ?? {} } }), {
          headers: { 'content-type': 'application/xml' },
        })
      }
      page++
      return new Response(JSON.stringify({ 'odata.metadata': 'm', value: page < 3 ? [{ Name: `${page}` }] : [] }), {
        headers: { 'content-type': 'application/json' },
      })
    })
    const names: unknown[] = []
    for await (const row of client.query('Catalog_X').select('Name').stream({ pageSize: 1 })) {
      names.push((row as { Name: unknown }).Name)
      if (names.length === 1) {
        // The base loses the field mid-stream: the stream goes on by its own schema.
        state.fields = { Ref_Key: 'Edm.Guid' }
        await source.refresh(conn)
      }
    }
    expect(names).toEqual(['1', '2'])
    await expect(client.query('Catalog_X').select('Name').get()).rejects.toThrow(UnknownSchemaNameError)
  })

  it('a client whose signal aborted starts no background load', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch, ttl: 0, refreshWindow: 0 })
    const controller = new AbortController()
    const client = await createClient(conn, { schemaSource: source, fetch, signal: controller.signal })
    controller.abort()
    await expect(client.query('Catalog_X').get()).rejects.toThrow()
    await flush()
    expect(state.loads).toBe(1)
  })

  it('a filter built before its field was in the schema, or before its type changed, is refused — built again, it goes', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid', Сумма: 'Edm.Double' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    type Row = { Новое: string; Сумма: number }
    const added = client.query<Row>('Catalog_X').filter((f) => f.Новое.eq('x'))
    const sum = client.query<Row>('Catalog_X').filter((f) => f.Сумма.eq(1.5))
    state.fields = { Ref_Key: 'Edm.Guid', Новое: 'Edm.String', Сумма: 'Edm.Int64' }
    await source.refresh(conn)
    await expect(added.get()).rejects.toMatchObject({ argument: 'filter', received: 'Новое' })
    await expect(sum.get()).rejects.toMatchObject({ argument: 'filter', received: 'Сумма' })
    expect(state.sent).toEqual([])
    await client
      .query<Row>('Catalog_X')
      .filter((f) => f.Новое.eq('x'))
      .get()
    expect(state.sent).toHaveLength(1)
    // Built again by the Int64 the base now has, 1.5 is refused as that type refuses it.
    expect(() => client.query<Row>('Catalog_X').filter((f) => f.Сумма.eq(1.5))).toThrow(InvalidArgumentError)
  })

  it('schemaRefreshed is called on the hooks object: a logger’s method keeps its this', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    class Log {
      readonly events: SchemaRefreshedEvent[] = []
      schemaRefreshed(e: SchemaRefreshedEvent) {
        this.events.push(e)
      }
    }
    const log = new Log()
    const client = await createClient(conn, { schemaSource: source, fetch, hooks: log })
    state.fields = { Ref_Key: 'Edm.Guid', Name: 'Edm.String' }
    await source.refresh(conn)
    void client.schema
    expect(log.events).toHaveLength(1)
  })

  it('after a refresh the client lets go of the index it was made with', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    const old = client.schema.index
    state.fields = { Ref_Key: 'Edm.Guid', Name: 'Edm.String' }
    await source.refresh(conn)
    void client.schema
    const { inspect } = await import('node:util')
    const held = client as unknown as { v3Opts: { metadataIndex: unknown }; opts: { metadataIndex: unknown } }
    expect(held.v3Opts.metadataIndex).not.toBe(old)
    expect(held.opts.metadataIndex).not.toBe(old)
    expect(inspect(client)).toBeDefined()
  })

  it('within ttl no call loads', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    await client.query('Catalog_X').get()
    await client.query('Catalog_X').get()
    await flush()
    expect(state.loads).toBe(1)
  })

  it('a schema the source forgot (delete) leaves the client on the last one it read', async () => {
    const { state, fetch } = base({ Ref_Key: 'Edm.Guid' })
    const source = new SchemaSource({ fetch })
    const client = await createClient(conn, { schemaSource: source, fetch })
    const old = client.schema
    source.delete(conn)
    await client.query('Catalog_X').get()
    expect(client.schema).toBe(old)
    expect(state.loads).toBe(1)
  })

  it('the source and its connection are not shown when the client is printed', async () => {
    const { fetch } = base({ Ref_Key: 'Edm.Guid' })
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch }), fetch })
    const { inspect } = await import('node:util')
    expect(inspect(client, { depth: 5 })).not.toContain("password: 'p'")
    expect(JSON.stringify(client)).not.toContain('"password"')
  })
})

describe('client.schema — a client given its index alone', () => {
  it('keeps its index; loadedAt is when the client was made, key its root and Basic user', () => {
    const before = Date.now()
    const client = new ODataV3Client({
      baseUrl: 'http://example.test/odata/',
      auth: BasicAuth({ username: 'Иванов', password: 'p:q' }),
      serverTimezone: 'Europe/Moscow',
      metadataIndex: TEST_INDEX,
    })
    const after = Date.now()
    const schema = client.schema
    expect(schema).toBe(client.schema)
    expect(schema.index).toBe(TEST_INDEX)
    expect(schema.loadedAt).toBeGreaterThanOrEqual(before)
    expect(schema.loadedAt).toBeLessThanOrEqual(after)
    expect(schema.key).toBe(schemaKey({ baseUrl: 'http://example.test/odata', auth: { username: 'Иванов' } }))
    expect(schema.fingerprint).toEqual(client.schema.fingerprint)
    expect(Object.isFrozen(schema)).toBe(true)
  })

  it('an Authorization header of another scheme gives the key an empty user name', () => {
    const client = new ODataV3Client({
      baseUrl: 'http://example.test/odata',
      auth: { scheme: 'basic', header: 'Bearer token' },
      serverTimezone: 'Europe/Moscow',
      metadataIndex: TEST_INDEX,
    })
    expect(client.schema.key).toBe(schemaKey({ baseUrl: 'http://example.test/odata', auth: { username: '' } }))
  })
})
