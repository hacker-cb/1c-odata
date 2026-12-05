import { createClient, DEFAULT_RETRY_POLICY, OneCDateTime, SchemaSource } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

// A source per test: the process-wide default would carry one test's schema into the next.
let schemaSource: SchemaSource
beforeEach(() => {
  schemaSource = new SchemaSource()
})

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

describe('createClient', () => {
  it('loads $metadata and returns a schema-driven client (DateTime parsed via index)', async () => {
    stubMetadata()
    server.use(
      http.get('http://example.test/odata/Catalog_X', () =>
        HttpResponse.json({
          'odata.metadata': 'meta',
          value: [{ Ref_Key: '00000000-0000-0000-0000-00000000000a', Date: '2025-03-15T15:00:00' }],
        }),
      ),
    )
    const client = await createClient(conn, { schemaSource })
    expect(client.metadataIndex?.entitySetToType['Catalog_X']).toBe('Catalog_X')
    const { value } = await client.query('Catalog_X').get()
    const date = value[0]?.Date
    expect(OneCDateTime.isOneCDateTime(date)).toBe(true)
    // The client's zone rides with the value: the instant is at hand.
    expect((date as OneCDateTime).toDate().toISOString()).toBe('2025-03-15T12:00:00.000Z')
  })

  it('takes the schema from the source: a second client makes no second download', async () => {
    let n = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () => {
        n++
        return HttpResponse.text(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } })
      }),
    )
    const [a, b] = await Promise.all([createClient(conn, { schemaSource }), createClient(conn, { schemaSource })])
    const c = await createClient(conn, { schemaSource })
    expect(n).toBe(1)
    expect(b.metadataIndex).toBe(a.metadataIndex)
    expect(c.metadataIndex).toBe(a.metadataIndex)
  })

  it('validateOnWrite uses the loaded schema (maxLength caught before any HTTP)', async () => {
    stubMetadata()
    const client = await createClient(conn, { schemaSource, validateOnWrite: true })
    await expect(client.entity('Catalog_X').create({ Code: 'TOO-LONG' })).rejects.toThrow(/Validation failed/)
  })

  it('the signal becomes the client umbrella signal (one signal cancels everything)', async () => {
    stubMetadata()
    server.use(
      http.get('http://example.test/odata/Catalog_X', () => HttpResponse.json({ 'odata.metadata': 'meta', value: [] })),
    )
    const controller = new AbortController()
    const client = await createClient(conn, { schemaSource, signal: controller.signal })
    controller.abort()
    await expect(client.query('Catalog_X').get()).rejects.toThrow()
  })

  it('an aborted signal starts nothing — no handler is set, so a download would fail otherwise', async () => {
    const controller = new AbortController()
    controller.abort(new Error('stop'))
    await expect(createClient(conn, { schemaSource, signal: controller.signal })).rejects.toThrow('stop')
  })

  it("the connection shape is the client's: the schema holds none (#367)", async () => {
    stubMetadata()
    const client = await createClient({ ...conn, shape: { int64Mode: 'string' } }, { schemaSource })
    expect(client.metadataIndex).not.toHaveProperty('shape')
    expect(client.shape).toEqual({ int64Mode: 'string' })
  })

  it('takes defaultSchemaSource where no source is given', async () => {
    stubMetadata()
    const client = await createClient({ ...conn, baseUrl: 'http://example.test/odata/' })
    expect(client.metadataIndex?.entitySetToType['Catalog_X']).toBe('Catalog_X')
  })
})

describe('createClient — retries', () => {
  it('the source retries the $metadata download by default', async () => {
    let n = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        n++ === 0
          ? HttpResponse.text('down', { status: 503 })
          : HttpResponse.text(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } }),
      ),
    )
    const client = await createClient(conn, { schemaSource })
    expect(client.metadataIndex?.entitySetToType['Catalog_X']).toBe('Catalog_X')
    expect(n).toBe(2)
  })

  it("the source's retry: false makes the download a single attempt", async () => {
    let n = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () => {
        n++
        return HttpResponse.text('down', { status: 503 })
      }),
    )
    await expect(createClient(conn, { schemaSource: new SchemaSource({ retry: false }) })).rejects.toMatchObject({
      status: 503,
    })
    expect(n).toBe(1)
  })

  it("retry is the client's alone — the download keeps the source's", async () => {
    let n = 0
    let m = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        m++ === 0
          ? HttpResponse.text('down', { status: 503 })
          : HttpResponse.text(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } }),
      ),
      http.get('http://example.test/odata/Catalog_X', () => {
        n++
        return HttpResponse.text('down', { status: 503 })
      }),
    )
    const fast = { ...DEFAULT_RETRY_POLICY, initialDelayMs: 1, maxDelayMs: 1, jitter: 'none' as const }
    const client = await createClient(conn, { schemaSource })
    expect(m).toBe(2) // the download retried, under the source's default policy
    await expect(client.query('Catalog_X').get()).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(1)

    n = 0
    const retrying = await createClient(conn, { schemaSource, retry: fast })
    await expect(retrying.query('Catalog_X').get()).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(1 + fast.maxRetries)
  })
})

// What the client's constructor would refuse is refused before the schema is fetched — no handler is set, so a
// request would fail the test (onUnhandledRequest: 'error') — and named as it was given.
describe('createClient checks its input before the download', () => {
  it.each([
    [{ retry: true }, 'retry'],
    [{ retry: { ...DEFAULT_RETRY_POLICY, maxRetries: Number.NaN } }, 'retry.maxRetries'],
    [{ retry: null }, 'retry'],
    [{ timeout: '30s' }, 'timeout'],
    [{ timeout: null }, 'timeout'],
    [{ timeout: -1 }, 'timeout'],
    [{ signal: 'stop' }, 'signal'],
    [{ schemaSource: {} }, 'schemaSource'],
  ])('%j → %s', async (opts, argument) => {
    const err = await createClient(conn, opts as never).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'InvalidArgumentError', argument })
  })

  it.each([
    [{ ...conn, baseUrl: undefined }, 'baseUrl'],
    [{ ...conn, baseUrl: 'http://example.test/odata ' }, 'baseUrl'],
    [{ ...conn, serverTimezone: 'Mars/Phobos' }, 'serverTimezone'],
    [{ ...conn, serverTimezone: '' }, 'serverTimezone'],
    [{ ...conn, serverTimezone: undefined }, 'serverTimezone'],
    [{ ...conn, auth: undefined }, 'auth'],
    [{ ...conn, serverTimezone: '+03:00' }, 'serverTimezone'],
    [{ ...conn, auth: { username: 'dom:u', password: 'p' } }, 'auth.username'],
    [{ ...conn, shape: { int64Mode: 'BigInt' } }, 'shape.int64Mode'],
  ])('connection %j → %s', async (bad, argument) => {
    await expect(createClient(bad as never, { schemaSource })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument,
    })
  })

  it('a null connection is an InvalidArgumentError, not a TypeError', async () => {
    await expect(createClient(null as never, { schemaSource })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      message: 'Connection must be an object',
    })
  })

  it('still takes a user with an empty password, as the client does', async () => {
    stubMetadata()
    const client = await createClient({ ...conn, auth: { username: 'Admin', password: '' } }, { schemaSource })
    expect(client.metadataIndex?.entitySetToType['Catalog_X']).toBe('Catalog_X')
  })
})

// The connection is read once — checked, then used for the download and the client both.
describe('createClient — one reading of the connection', () => {
  it('a connection changed during the download changes neither the schema nor the client', async () => {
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
    const client = await createClient(live, { schemaSource })
    expect(client.baseUrl).toBe('http://example.test/odata')
    expect(client.shape).toEqual({ int64Mode: 'bigint' })
    await client.query('Catalog_X').get()
    expect(authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
  })
})

describe('createClient — fetch and the options it replaced', () => {
  it("one fetch for the schema's download and the client's requests", async () => {
    const urls: string[] = []
    const fetch = async (url: string) => {
      urls.push(url)
      return url.endsWith('/$metadata')
        ? new Response(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } })
        : Response.json({ 'odata.metadata': 'meta', value: [] })
    }
    const client = await createClient({ ...conn, baseUrl: 'http://nowhere.test/odata' }, { schemaSource, fetch })
    await client.query('Catalog_X').get()
    expect(urls.map((u) => new URL(u).pathname)).toEqual(['/odata/$metadata', '/odata/Catalog_X'])
  })

  it.each([
    [{ client: { timeout: 1 } }, 'client'],
    [{ filter: () => true }, 'filter'],
    [{ fetch: 'x' }, 'fetch'],
  ])("refuses createDynamicClient's %j before anything starts", async (opts, argument) => {
    await expect(createClient(conn, { schemaSource, ...(opts as object) } as never)).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument,
    })
  })
})
