import {
  BasicAuth,
  DEFAULT_RETRY_POLICY,
  HTTPError,
  MetadataError,
  type RetryPolicy,
  TimeoutError,
} from '@1c-odata/client'
import { delay, HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_METADATA_RETRY_POLICY, fetchMetadataIndex, fetchMetadataXml } from '../../../src/schema/fetch.js'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

describe('fetchMetadataXml', () => {
  it('GETs <baseUrl>/$metadata with Basic auth', async () => {
    let receivedAuth: string | null = null
    server.use(
      http.get('http://example.test/odata/$metadata', ({ request }) => {
        receivedAuth = request.headers.get('authorization')
        return new HttpResponse('<edmx:Edmx/>', {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        })
      }),
    )
    const xml = await fetchMetadataXml({
      baseUrl: 'http://example.test/odata',
      auth: BasicAuth({ username: 'u', password: 'p' }),
      timeout: 30_000,
    })
    expect(xml).toBe('<edmx:Edmx/>')
    expect(receivedAuth).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
  })

  it.each(['http://example.test/odata?x=1', 'http://example.test/odata/?x=1', 'http://example.test/odata#f'])(
    'refuses a baseUrl with a query string or fragment before any request (#309) — %s',
    async (baseUrl) => {
      // No handler: an attempted request would fail the test (onUnhandledRequest: 'error').
      await expect(
        fetchMetadataXml({ baseUrl, auth: BasicAuth({ username: 'u', password: 'p' }) }),
      ).rejects.toMatchObject({ name: 'InvalidArgumentError', argument: 'baseUrl' })
    },
  )

  // #320: from untyped code an `undefined` baseUrl reached normalizeBaseUrl and failed as a bare TypeError.
  it.each([
    [undefined, /^baseUrl is required/],
    ['', /^baseUrl is required/],
    ['http://example.test/odata ', /whitespace/],
    ['ftp://example.test/odata', /http: or https:/],
  ])('refuses baseUrl %j before any request (#320)', async (baseUrl, message) => {
    const err = await fetchMetadataXml({
      baseUrl: baseUrl as string,
      auth: BasicAuth({ username: 'u', password: 'p' }),
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'InvalidArgumentError', argument: 'baseUrl' })
    expect((err as Error).message).toMatch(message)
  })

  it('refuses credentials in baseUrl before any request, naming none of them (#333)', async () => {
    const err = await fetchMetadataXml({
      baseUrl: 'http://leaked-user:leaked-pass@example.test/odata',
      auth: BasicAuth({ username: 'u', password: 'p' }),
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'InvalidArgumentError', argument: 'baseUrl' })
    expect((err as Error).message).not.toMatch(/leaked/)
  })

  // #345: the header rule of the client's constructor — no `auth`, a bare { username, password }, a line break.
  it.each([undefined, { username: 'u', password: 'p' }, { scheme: 'basic', header: 'Basic leaked\r\nX: 1' }])(
    'refuses an auth that is no valid built header before any request — %j',
    async (auth) => {
      const err = await fetchMetadataXml({ baseUrl: 'http://example.test/odata', auth: auth as never }).catch(
        (e: unknown) => e,
      )
      expect(err).toMatchObject({ name: 'InvalidArgumentError', argument: 'auth' })
      expect((err as Error).message).not.toMatch(/leaked/)
    },
  )

  it.each([
    { auth: { username: 'u', password: 'p' }, serverTimezone: 'Europe/Moscow' },
    { serverTimezone: 'Europe/Moscow' },
  ])('fetchMetadataIndex refuses a connection without baseUrl as InvalidArgumentError — %j (#320)', async (conn) => {
    await expect(fetchMetadataIndex(conn as never)).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'baseUrl',
    })
  })

  it('throws on non-2xx with helpful message', async () => {
    server.use(
      http.get('http://example.test/odata/$metadata', () => HttpResponse.text('Unauthorized', { status: 401 })),
    )
    await expect(
      fetchMetadataXml({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        timeout: 30_000,
      }),
    ).rejects.toThrow(/401/)
  })

  it('strips trailing slash from baseUrl', async () => {
    let url: string | null = null
    server.use(
      http.get('http://example.test/odata/$metadata', ({ request }) => {
        url = request.url
        return HttpResponse.text('<edmx:Edmx/>', { status: 200 })
      }),
    )
    await fetchMetadataXml({
      baseUrl: 'http://example.test/odata/',
      auth: BasicAuth({ username: 'u', password: 'p' }),
      timeout: 30_000,
    })
    expect(url).toBe('http://example.test/odata/$metadata')
  })

  it('throws a helpful MetadataError when a 200 response is HTML, not EDMX', async () => {
    server.use(
      http.get(
        'http://example.test/odata/$metadata',
        () =>
          new HttpResponse('<!DOCTYPE html><html><body>Please log in</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
      ),
    )
    expect.assertions(3)
    try {
      await fetchMetadataXml({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        timeout: 30_000,
      })
    } catch (e) {
      expect(e).toBeInstanceOf(MetadataError)
      expect((e as Error).message).toMatch(/not EDMX/i)
      expect((e as MetadataError).request?.url).toBe('http://example.test/odata/$metadata')
    }
  })

  it('rejects an XML-shaped response that is not EDMX (no <edmx:Edmx> root)', async () => {
    // e.g. an OData service document or some other XML page at the wrong URL —
    // XML-shaped, so it must be caught by the EDMX-root check, not just a
    // "looks like XML" heuristic (raw callers write this straight to disk).
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text('<service xml:base="http://example.test/odata/"/>', {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        }),
      ),
    )
    await expect(
      fetchMetadataXml({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        timeout: 30_000,
      }),
    ).rejects.toThrow(MetadataError)
  })

  it('rejects a non-EDMX body that merely contains the <edmx:Edmx> substring (not the root)', async () => {
    // The root is <other>; <edmx:Edmx> appears only inside CDATA. An unanchored
    // substring scan would wrongly accept this — the root must actually be it.
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text('<other><![CDATA[<edmx:Edmx>]]></other>', {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        }),
      ),
    )
    await expect(
      fetchMetadataXml({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        timeout: 30_000,
      }),
    ).rejects.toThrow(MetadataError)
  })

  it('accepts EDMX preceded by an XML declaration and a leading comment', async () => {
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text('<?xml version="1.0" encoding="UTF-8"?>\n<!-- generated --><edmx:Edmx Version="1.0"/>', {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        }),
      ),
    )
    await expect(
      fetchMetadataXml({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        timeout: 30_000,
      }),
    ).resolves.toContain('<edmx:Edmx')
  })
})

describe('fetchMetadataXml — EDMX root check', () => {
  // A non-EDMX body goes into the error past the transport: an echo of this request's own credentials is
  // scrubbed there, the part before and after the cut alike.
  it("scrubs the request's own Authorization and password out of the body it quotes", async () => {
    const header = `Basic ${Buffer.from('u:s3cret-pass').toString('base64')}`
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text(`<html>${'x'.repeat(180)}${header} — u:s3cret-pass</html>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      ),
    )
    const err = (await fetchMetadataXml({
      baseUrl: 'http://example.test/odata',
      auth: BasicAuth({ username: 'u', password: 's3cret-pass' }),
    }).catch((e: unknown) => e)) as Error
    expect(err).toBeInstanceOf(MetadataError)
    expect(err.message).toContain('[redacted]')
    expect(err.message).not.toContain(Buffer.from('u:s3cret-pass').toString('base64').slice(0, 12))
    expect(err.message).not.toContain('s3cret')
  })

  it('rejects a run of comments with no EDMX root at once, without backtracking (ReDoS)', async () => {
    // A lazy comment body that may cross `-->` splits N comments 2^(N-1) ways:
    // 26 took 0.25–1 s, 32 several seconds; 40 would block the event loop for
    // hours, so a regression fails here on time rather than hanging the run.
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text(`${'<!--a-->'.repeat(32)}<x/>`, {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        }),
      ),
    )
    const started = performance.now()
    await expect(
      fetchMetadataXml({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        timeout: 30_000,
      }),
    ).rejects.toThrow(MetadataError)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('still accepts EDMX after several comments and whitespace', async () => {
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text('<!-- a --> <!-- b -->\n<!---->\n<edmx:Edmx Version="1.0"/>', { status: 200 }),
      ),
    )
    await expect(
      fetchMetadataXml({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        timeout: 30_000,
      }),
    ).resolves.toContain('<edmx:Edmx')
  })
})

describe('fetchMetadataIndex', () => {
  const conn = {
    baseUrl: 'http://example.test/odata',
    auth: { username: 'u', password: 'p' },
    serverTimezone: 'UTC',
  }

  it('attaches request context to a MetadataError from malformed EDMX (valid root, bad body)', async () => {
    // Passes the <edmx:Edmx> root guard but parseEdmx fails deeper (no
    // DataServices/Schema) — exercises parseEdmxWithContext's context attach.
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text('<edmx:Edmx></edmx:Edmx>', { status: 200, headers: { 'Content-Type': 'application/xml' } }),
      ),
    )
    expect.assertions(2)
    try {
      await fetchMetadataIndex(conn)
    } catch (e) {
      expect(e).toBeInstanceOf(MetadataError)
      expect((e as MetadataError).request?.url).toBe('http://example.test/odata/$metadata')
    }
  })
})

// #333: the whole connection is checked before the download — validateConnection's rules but an empty password.
describe('fetchMetadataIndex checks the connection before any request (#333)', () => {
  const MINI_EDMX = `<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Catalog_X"><Key><PropertyRef Name="Ref_Key"/></Key><Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/></EntityType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true"><EntitySet Name="Catalog_X" EntityType="StandardODATA.Catalog_X"/></EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`
  const conn = {
    baseUrl: 'http://example.test/odata',
    auth: { username: 'u', password: 'p' },
    serverTimezone: 'Europe/Moscow',
  }
  let requests = 0
  beforeEach(() => {
    requests = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () => {
        requests++
        return HttpResponse.text(MINI_EDMX, { headers: { 'Content-Type': 'application/xml' } })
      }),
    )
  })

  it.each([
    [{ ...conn, auth: undefined }, 'auth'],
    [{ ...conn, auth: { password: 'p' } }, 'auth.username'],
    [{ ...conn, auth: { username: 'u' } }, 'auth.password'],
    [{ ...conn, baseUrl: 'http://u:p@example.test/odata' }, 'baseUrl'],
    // #345: a typo in shape would be baked into the index, refused by parseMetadataIndex on its next load.
    [{ ...conn, shape: { int64Mode: 'BigInt' } }, 'shape.int64Mode'],
    [{ ...conn, shape: { dateMode: 'Date' } }, 'shape.dateMode'],
    [{ ...conn, shape: [] }, 'shape'],
    // #345: Basic auth cannot carry a ':' in the user name.
    [{ ...conn, auth: { username: 'dom:u', password: 'p' } }, 'auth.username'],
  ])('refuses %j → %s', async (bad, argument) => {
    await expect(fetchMetadataIndex(bad as never)).rejects.toMatchObject({ name: 'InvalidArgumentError', argument })
    expect(requests).toBe(0)
  })

  it.each([null, undefined, 'http://example.test/odata'])(
    'refuses a connection that is no object — %j',
    async (bad) => {
      const err = await fetchMetadataIndex(bad as never).catch((e: unknown) => e)
      expect(err).toMatchObject({ name: 'InvalidArgumentError', message: 'Connection must be an object' })
      expect(requests).toBe(0)
    },
  )

  // Not used by the download — a call without it, to cache the index, works as before.
  it.each([undefined, '', 'Mars/Phobos'])('does not check serverTimezone — %j', async (serverTimezone) => {
    const index = await fetchMetadataIndex({ ...conn, serverTimezone } as never)
    expect(index.entitySetToType['Catalog_X']).toBe('Catalog_X')
    expect(requests).toBe(1)
  })

  it('takes a user of 1С with an empty password', async () => {
    const index = await fetchMetadataIndex({ ...conn, auth: { username: 'Admin', password: '' } })
    expect(index.entitySetToType['Catalog_X']).toBe('Catalog_X')
    expect(requests).toBe(1)
  })
})

describe('fetchMetadataXml — retries (#304)', () => {
  const URL = 'http://example.test/odata/$metadata'
  const EDMX = '<edmx:Edmx/>'
  const base = {
    baseUrl: 'http://example.test/odata',
    auth: BasicAuth({ username: 'u', password: 'p' }),
    timeout: 30_000,
  }
  /** A fast, deterministic policy — the default's shape with 1 ms pauses. */
  const fast: RetryPolicy = { ...DEFAULT_RETRY_POLICY, initialDelayMs: 1, maxDelayMs: 1, jitter: 'none' }

  /** Answer each GET with the next of `replies` (the last one repeats); count the calls. */
  function stub(...replies: (() => Response | Promise<Response>)[]): { calls: () => number } {
    let n = 0
    server.use(
      http.get(URL, () => {
        const reply = replies[Math.min(n, replies.length - 1)]
        n++
        return reply?.() ?? HttpResponse.text(EDMX)
      }),
    )
    return { calls: () => n }
  }
  const ok = () => HttpResponse.text(EDMX, { status: 200, headers: { 'Content-Type': 'application/xml' } })
  const status = (s: number) => () => HttpResponse.text('down', { status: s })

  it('retries a 503 by default and returns the EDMX of the next attempt', async () => {
    const s = stub(status(503), ok)
    await expect(fetchMetadataXml(base)).resolves.toBe(EDMX)
    expect(s.calls()).toBe(2)
  })

  it.each([
    ['application/json', '{"message":"Service Unavailable"}'],
    ['application/problem+json', '{"title":"Service Unavailable","status":503}'],
  ])('retries a 503 with %s and no odata.error by default (#307)', async (ct, body) => {
    const s = stub(() => new HttpResponse(body, { status: 503, headers: { 'content-type': ct } }), ok)
    await expect(fetchMetadataXml(base)).resolves.toBe(EDMX)
    expect(s.calls()).toBe(2)
  })

  it('a balancer’s JSON 503 that persists ends as an HTTPError with the status (#307)', async () => {
    const s = stub(() => HttpResponse.json({ message: 'Service Unavailable' }, { status: 503 }))
    const err = await fetchMetadataXml({ ...base, retry: { ...fast, maxRetries: 1 } }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HTTPError)
    expect((err as HTTPError).status).toBe(503)
    expect((err as HTTPError).errorFormat).toBe('none')
    expect(s.calls()).toBe(2)
  })

  it('retries a network failure by default', async () => {
    const s = stub(() => HttpResponse.error(), ok)
    await expect(fetchMetadataXml(base)).resolves.toBe(EDMX)
    expect(s.calls()).toBe(2)
  })

  it('retries a 502 by default', async () => {
    const s = stub(status(502), ok)
    await expect(fetchMetadataXml(base)).resolves.toBe(EDMX)
    expect(s.calls()).toBe(2)
  })

  it('does not retry a 504 by default — a gateway that gave up waiting would only wait as long again', async () => {
    const s = stub(status(504), ok)
    await expect(fetchMetadataXml(base)).rejects.toMatchObject({ status: 504 })
    expect(s.calls()).toBe(1)
  })

  it('retries a 504 under the client’s DEFAULT_RETRY_POLICY', async () => {
    const s = stub(status(504), ok)
    await expect(fetchMetadataXml({ ...base, retry: DEFAULT_RETRY_POLICY })).resolves.toBe(EDMX)
    expect(s.calls()).toBe(2)
  })

  it('DEFAULT_METADATA_RETRY_POLICY is the client default without 504, deeply frozen', () => {
    expect(DEFAULT_METADATA_RETRY_POLICY).toEqual({ ...DEFAULT_RETRY_POLICY, retryableStatuses: [502, 503] })
    expect(Object.isFrozen(DEFAULT_METADATA_RETRY_POLICY)).toBe(true)
    expect(Object.isFrozen(DEFAULT_METADATA_RETRY_POLICY.retryableStatuses)).toBe(true)
    expect(Object.isFrozen(DEFAULT_METADATA_RETRY_POLICY.retryableMethods)).toBe(true)
  })

  it('does not retry a status outside the policy (500, 401)', async () => {
    const s500 = stub(status(500), ok)
    await expect(fetchMetadataXml(base)).rejects.toMatchObject({ status: 500 })
    expect(s500.calls()).toBe(1)
    server.resetHandlers()
    const s401 = stub(status(401), ok)
    await expect(fetchMetadataXml(base)).rejects.toMatchObject({ status: 401 })
    expect(s401.calls()).toBe(1)
  })

  it('does not retry a 200 that is not EDMX', async () => {
    const s = stub(() => HttpResponse.text('<html/>', { status: 200, headers: { 'Content-Type': 'text/html' } }), ok)
    await expect(fetchMetadataXml(base)).rejects.toBeInstanceOf(MetadataError)
    expect(s.calls()).toBe(1)
  })

  it('retry: false makes a single attempt', async () => {
    const s = stub(status(503), ok)
    await expect(fetchMetadataXml({ ...base, retry: false })).rejects.toMatchObject({ status: 503 })
    expect(s.calls()).toBe(1)
  })

  it('an invalid retry policy is an InvalidArgumentError before any request (#308)', async () => {
    const s = stub(status(503))
    await expect(fetchMetadataXml({ ...base, retry: { ...fast, maxRetries: Number.NaN } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'retry.maxRetries',
    })
    await expect(fetchMetadataXml({ ...base, retry: true as unknown as RetryPolicy })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'retry',
    })
    // `null` is refused, not taken for the default policy.
    await expect(fetchMetadataXml({ ...base, retry: null as unknown as RetryPolicy })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'retry',
    })
    const conn = { baseUrl: base.baseUrl, auth: { username: 'u', password: 'p' }, serverTimezone: 'UTC' }
    await expect(fetchMetadataIndex(conn, { retry: null as unknown as RetryPolicy })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'retry',
    })
    expect(s.calls()).toBe(0)
  })

  it('a timeout that is not a finite non-negative number is an InvalidArgumentError before any request (#352)', async () => {
    const s = stub(ok)
    const conn = { baseUrl: base.baseUrl, auth: { username: 'u', password: 'p' }, serverTimezone: 'UTC' }
    // `null` included: refused, not taken for the default 120 s.
    for (const timeout of [Number.NaN, -1, Number.POSITIVE_INFINITY, '30s', '120000', null]) {
      for (const call of [
        () => fetchMetadataXml({ ...base, timeout: timeout as number }),
        () => fetchMetadataIndex(conn, { timeout: timeout as number }),
      ]) {
        const err = await call().catch((e: unknown) => e)
        expect(err).toMatchObject({ name: 'InvalidArgumentError', argument: 'timeout' })
        expect(Object.is((err as { received: unknown }).received, timeout)).toBe(true)
      }
    }
    expect(s.calls()).toBe(0)
  })

  it('timeout: 0 downloads with no timeout — no timer of 120 000 ms or any other', async () => {
    const s = stub(ok)
    const spy = vi.spyOn(globalThis, 'setTimeout')
    try {
      await expect(fetchMetadataXml({ ...base, timeout: 0 })).resolves.toContain('Edmx')
      expect(spy.mock.calls.filter(([, ms]) => ms === 120_000 || ms === 30_000)).toEqual([])
    } finally {
      spy.mockRestore()
    }
    expect(s.calls()).toBe(1)
  })

  it('gives up after maxRetries and throws the last attempt’s error', async () => {
    const s = stub(status(502), status(502), status(503))
    const err = await fetchMetadataXml({ ...base, retry: { ...fast, maxRetries: 2 } }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HTTPError)
    expect((err as HTTPError).status).toBe(503)
    expect(s.calls()).toBe(3)
  })

  it('does not retry a timeout — the per-attempt timeout is never multiplied', async () => {
    const s = stub(async () => {
      await delay(1_000)
      return ok()
    })
    await expect(fetchMetadataXml({ ...base, timeout: 50, retry: fast })).rejects.toBeInstanceOf(TimeoutError)
    expect(s.calls()).toBe(1)
  })

  it('an abort during the pause between attempts ends the download at once, with no next attempt', async () => {
    const s = stub(status(503), ok)
    let replied = 0
    const onReply = () => {
      replied++
    }
    server.events.on('response:mocked', onReply)
    try {
      const controller = new AbortController()
      const reason = new Error('cancelled by caller')
      const started = Date.now()
      // Settled into a value at once, so an early rejection is never unhandled.
      const outcome = fetchMetadataXml({
        ...base,
        signal: controller.signal,
        retry: { ...fast, initialDelayMs: 10_000, maxDelayMs: 10_000 },
      }).then(
        () => 'resolved',
        (e: unknown) => e,
      )
      // The first reply is out, and a beat later read: the 10 s pause is under way.
      await vi.waitFor(() => expect(replied).toBe(1))
      await delay(50)
      controller.abort(reason)
      expect(await outcome).toBe(reason)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(s.calls()).toBe(1)
    } finally {
      server.events.removeListener('response:mocked', onReply)
    }
  })

  it('an already-aborted signal makes no attempt', async () => {
    const s = stub(ok)
    const controller = new AbortController()
    controller.abort(new Error('gone'))
    await expect(fetchMetadataXml({ ...base, signal: controller.signal })).rejects.toThrow('gone')
    expect(s.calls()).toBe(0)
  })

  it('fetchMetadataIndex forwards retry', async () => {
    const conn = { baseUrl: 'http://example.test/odata', auth: { username: 'u', password: 'p' }, serverTimezone: 'UTC' }
    const s = stub(status(503), ok)
    await expect(fetchMetadataIndex(conn, { retry: false })).rejects.toMatchObject({ status: 503 })
    expect(s.calls()).toBe(1)
    server.resetHandlers()
    // A 500 the default never retries: only the policy handed down can.
    const s2 = stub(status(500), ok)
    const on500 = { ...fast, retryableStatuses: [500] }
    // `ok` is a bare root, so the parse fails — past the download, which retried.
    await expect(fetchMetadataIndex(conn, { retry: on500 })).rejects.toBeInstanceOf(MetadataError)
    expect(s2.calls()).toBe(2)
  })
})

// #345: the values checked are the values sent — each field of the connection read once.
describe('fetchMetadataIndex — one reading of the connection', () => {
  it('reads baseUrl, the credentials and shape once, and sends what it checked', async () => {
    let authorization: string | null = null
    server.use(
      http.get('http://example.test/odata/$metadata', ({ request }) => {
        authorization = request.headers.get('authorization')
        return HttpResponse.text(
          '<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0"><edmx:DataServices><Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm"><EntityContainer Name="StandardODATA"/></Schema></edmx:DataServices></edmx:Edmx>',
          { headers: { 'Content-Type': 'application/xml' } },
        )
      }),
    )
    const reads = { baseUrl: 0, username: 0, password: 0, shape: 0 }
    const conn = {
      get baseUrl() {
        return reads.baseUrl++ === 0 ? 'http://example.test/odata' : 'http://u:p@other.test/odata'
      },
      auth: {
        get username() {
          return reads.username++ === 0 ? 'u' : 'a:b'
        },
        get password() {
          return reads.password++ === 0 ? 'p' : 'other'
        },
      },
      get shape() {
        return reads.shape++ === 0 ? { int64Mode: 'bigint' as const } : { int64Mode: 'BigInt' as never }
      },
    }
    const index = await fetchMetadataIndex(conn as never)
    expect(reads).toEqual({ baseUrl: 1, username: 1, password: 1, shape: 1 })
    expect(authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
    // The shape is checked as read once, and is the client's: the index carries the default one.
    expect(index.shape).toEqual({ int64Mode: 'number', dateMode: 'date' })
  })
})
