// #369: a client of `createClient` reads its `SchemaSource`'s current snapshot at each call — `client.schema`, a
// new snapshot from the next call on, `hooks.schemaRefreshed` once per change; a client given its index alone
// keeps it.

import {
  BasicAuth,
  createClient,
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
  const state = { fields, loads: 0, sent: [] as string[] }
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/$metadata')) {
      state.loads++
      return new Response(testEdmx({ sets: { Catalog_X: state.fields } }), {
        headers: { 'content-type': 'application/xml' },
      })
    }
    state.sent.push(url)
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
