import { DEFAULT_RETRY_POLICY } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createDynamicClient } from '../../src/dynamic-client.js'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const MINI_EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Catalog_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Date" Type="Edm.DateTime" Nullable="true"/>
        <Property Name="Code" Type="Edm.String" Nullable="false" MaxLength="3"/>
      </EntityType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Catalog_X" EntityType="StandardODATA.Catalog_X"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

const conn = {
  baseUrl: 'http://example.test/odata',
  auth: { username: 'u', password: 'p' },
  serverTimezone: 'Europe/Moscow',
}

function stubMetadata() {
  server.use(
    http.get('http://example.test/odata/$metadata', () =>
      HttpResponse.text(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } }),
    ),
  )
}

describe('createDynamicClient', () => {
  it('fetches $metadata and returns a schema-driven client (DateTime parsed via index)', async () => {
    stubMetadata()
    server.use(
      http.get('http://example.test/odata/Catalog_X', () =>
        HttpResponse.json({ 'odata.metadata': 'meta', value: [{ Ref_Key: 'a', Date: '2025-03-15T15:00:00' }] }),
      ),
    )
    const client = await createDynamicClient(conn)
    expect(client.metadataIndex?.entitySetToType['Catalog_X']).toBe('Catalog_X')
    const { value } = await client.query('Catalog_X').get()
    expect(value[0]?.Date).toBeInstanceOf(Date)
  })

  it('validateOnWrite uses the fetched schema (maxLength caught before any HTTP)', async () => {
    stubMetadata()
    const client = await createDynamicClient(conn, { validateOnWrite: true })
    await expect(client.entity('Catalog_X').create({ Code: 'TOO-LONG' })).rejects.toThrow(/Validation failed/)
  })

  it('top-level signal becomes the client umbrella signal (one signal cancels everything)', async () => {
    stubMetadata()
    server.use(
      http.get('http://example.test/odata/Catalog_X', () => HttpResponse.json({ 'odata.metadata': 'meta', value: [] })),
    )
    const controller = new AbortController()
    const client = await createDynamicClient(conn, { signal: controller.signal })
    controller.abort()
    await expect(client.query('Catalog_X').get()).rejects.toThrow()
  })
})

describe('createDynamicClient — retries (#304)', () => {
  it('retries the $metadata download by default', async () => {
    let n = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        n++ === 0
          ? HttpResponse.text('down', { status: 503 })
          : HttpResponse.text(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } }),
      ),
    )
    const client = await createDynamicClient(conn)
    expect(client.metadataIndex?.entitySetToType['Catalog_X']).toBe('Catalog_X')
    expect(n).toBe(2)
  })

  it('top-level retry: false makes the download a single attempt', async () => {
    let n = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () => {
        n++
        return HttpResponse.text('down', { status: 503 })
      }),
    )
    await expect(createDynamicClient(conn, { retry: false })).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(1)
  })

  it('the download’s retry does not reach the client — it keeps no retries unless client.retry is set', async () => {
    stubMetadata()
    let n = 0
    server.use(
      http.get('http://example.test/odata/Catalog_X', () => {
        n++
        return HttpResponse.text('down', { status: 503 })
      }),
    )
    const fast = { ...DEFAULT_RETRY_POLICY, initialDelayMs: 1, maxDelayMs: 1, jitter: 'none' as const }
    const client = await createDynamicClient(conn, { retry: fast })
    await expect(client.query('Catalog_X').get()).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(1)

    n = 0
    const retrying = await createDynamicClient(conn, { retry: false, client: { retry: fast } })
    await expect(retrying.query('Catalog_X').get()).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(1 + fast.maxRetries)
  })
})

// #320: what the client's constructor would refuse is refused before the `$metadata` download — no handler is
// set, so a request would fail the test (onUnhandledRequest: 'error') — and named as it was given.
describe('createDynamicClient checks its input before the download (#320)', () => {
  it.each([
    [{ retry: true }, 'client.retry'],
    [{ retry: { ...DEFAULT_RETRY_POLICY, maxRetries: Number.NaN } }, 'client.retry.maxRetries'],
    [{ retry: null }, 'client.retry'],
    // #352: a timeout that is not a finite non-negative number.
    [{ timeout: '30s' }, 'client.timeout'],
    [{ timeout: null }, 'client.timeout'],
    [{ timeout: -1 }, 'client.timeout'],
  ])('client %j → %s', async (client, argument) => {
    const err = await createDynamicClient(conn, { client: client as never }).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'InvalidArgumentError', argument })
    expect((err as Error).message.startsWith(`${argument} must be`)).toBe(true)
  })

  // 0.14 removed `filter`; no handler is set, so a download would fail otherwise.
  it('refuses the removed filter option', async () => {
    await expect(createDynamicClient(conn, { filter: () => true } as never)).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'filter',
    })
  })

  it.each([
    [{ ...conn, baseUrl: undefined }, 'baseUrl'],
    [{ ...conn, baseUrl: 'http://example.test/odata ' }, 'baseUrl'],
  ])('connection %j → %s', async (bad, argument) => {
    await expect(createDynamicClient(bad as never)).rejects.toMatchObject({ name: 'InvalidArgumentError', argument })
  })

  // #333: the timezone the constructor would refuse, and a connection with no `auth` or none at all, fail before
  // the download — no handler is set — as an InvalidArgumentError naming the field.
  it.each([
    [{ ...conn, serverTimezone: 'Mars/Phobos' }, 'serverTimezone'],
    [{ ...conn, serverTimezone: '' }, 'serverTimezone'],
    [{ ...conn, serverTimezone: undefined }, 'serverTimezone'],
    [{ ...conn, auth: undefined }, 'auth'],
    // #345: a fixed offset, a ':' in the user name, a typo in shape.
    [{ ...conn, serverTimezone: '+03:00' }, 'serverTimezone'],
    [{ ...conn, auth: { username: 'dom:u', password: 'p' } }, 'auth.username'],
    [{ ...conn, shape: { int64Mode: 'BigInt' } }, 'shape.int64Mode'],
  ])('connection %j → %s (#333)', async (bad, argument) => {
    await expect(createDynamicClient(bad as never)).rejects.toMatchObject({ name: 'InvalidArgumentError', argument })
  })

  it('a null connection is an InvalidArgumentError, not a TypeError (#333)', async () => {
    await expect(createDynamicClient(null as never)).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      message: 'Connection must be an object',
    })
  })

  it('still takes a user with an empty password, as the client does', async () => {
    stubMetadata()
    const client = await createDynamicClient({ ...conn, auth: { username: 'Admin', password: '' } })
    expect(client.metadataIndex?.entitySetToType['Catalog_X']).toBe('Catalog_X')
  })
})

// #345: the connection is read once — checked, then used for the download and the client both.
describe('createDynamicClient — one reading of the connection', () => {
  it('a connection changed during the download changes neither the index nor the client', async () => {
    let authorization: string | null = null
    server.use(
      http.get('http://example.test/odata/$metadata', async () => {
        live.baseUrl = 'http://other.test/odata'
        live.auth.password = 'changed'
        live.shape.int64Mode = 'string'
        return HttpResponse.text(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } })
      }),
      http.get('http://example.test/odata/Catalog_X', ({ request }) => {
        authorization = request.headers.get('authorization')
        return HttpResponse.json({ value: [] })
      }),
    )
    const live = { ...conn, auth: { ...conn.auth }, shape: { int64Mode: 'bigint' as 'bigint' | 'string' } }
    const client = await createDynamicClient(live)
    expect(client.baseUrl).toBe('http://example.test/odata')
    expect(client.metadataIndex?.shape?.int64Mode).toBe('bigint')
    await client.query('Catalog_X').get()
    expect(authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
  })
})
