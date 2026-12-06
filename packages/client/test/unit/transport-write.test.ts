import type { MetadataIndex } from '@1c-odata/client'
import { BasicAuth, InvalidArgumentError, ODataV3Client, OneCDateTime } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { NO_CALL_OPTIONS } from '../../src/client/options.js'
import { testIndex, withCommonSets } from '../fixtures/schema.js'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const baseUrl = 'http://example.test/odata'
const auth = BasicAuth({ username: 'u', password: 'p' })

describe('transport write methods', () => {
  const metadataIndex = testIndex(withCommonSets())
  it('transportPost sends POST with JSON body + Content-Type; Content-Length is left to the platform', async () => {
    // Box pattern: assignments inside the MSW callback don't widen a
    // closed-over `let` for TS control flow — a property write does.
    const received: { current: { method: string; ct: string | null; cl: string | null; body: string } | null } = {
      current: null,
    }
    server.use(
      http.post(`${baseUrl}/Catalog_X`, async ({ request }) => {
        received.current = {
          method: request.method,
          ct: request.headers.get('content-type'),
          cl: request.headers.get('content-length'),
          body: await request.text(),
        }
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1', Code: 'X' }, { status: 201 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const r = await c.transportPost(`${baseUrl}/Catalog_X`, { Code: 'X' }, NO_CALL_OPTIONS, 'Catalog_X')
    expect(r.status).toBe(201)
    expect(received.current?.method).toBe('POST')
    expect(received.current?.ct).toBe('application/json')
    // We no longer set Content-Length by hand — a manual one is the forbidden
    // fetch header undici rejects (UND_ERR_INVALID_ARG) behind a ProxyAgent.
    // fetch/undici derives it from the body on the wire, below MSW's fetch-level
    // interception, so the intercepted Request reports null.
    expect(received.current?.cl).toBeNull()
    expect(JSON.parse(received.current?.body ?? '')).toEqual({ Code: 'X' })
  })

  // NOTE: parentheses are reserved in MSW's path-to-regexp matcher, so the
  // key-URL handlers below use a RegExp (matching the convention already used
  // in test/client.test.ts) instead of a string template.
  it('transportPatch sends PATCH with JSON body', async () => {
    server.use(
      http.patch(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1', Code: 'Y' }, { status: 200 }),
      ),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const r = await c.transportPatch(
      `${baseUrl}/Catalog_X(guid'00000000-0000-0000-0000-00000000000a')`,
      { Code: 'Y' },
      NO_CALL_OPTIONS,
      'Catalog_X',
    )
    expect(r.status).toBe(200)
  })

  it('transportPut sends PUT with JSON body', async () => {
    server.use(
      http.put(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1', Code: 'Z' }, { status: 200 }),
      ),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const r = await c.transportPut(
      `${baseUrl}/Catalog_X(guid'00000000-0000-0000-0000-00000000000a')`,
      { Code: 'Z' },
      NO_CALL_OPTIONS,
      'Catalog_X',
    )
    expect(r.status).toBe(200)
  })

  it('transportDelete sends DELETE with no body but explicit Content-Length: 0', async () => {
    let cl: string | null = null
    server.use(
      http.delete(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, ({ request }) => {
        cl = request.headers.get('content-length')
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const r = await c.transportDelete(
      `${baseUrl}/Catalog_X(guid'00000000-0000-0000-0000-00000000000a')`,
      NO_CALL_OPTIONS,
      'Catalog_X',
    )
    expect(r.status).toBe(204)
    expect(cl).toBe('0')
  })

  it('does not hand fetch a manual Content-Length on a body write (undici rejects it)', async () => {
    // Regression: a manually-set Content-Length is a forbidden fetch header that
    // undici rejects (UND_ERR_INVALID_ARG) once it conflicts with the one undici
    // derives from the body — surfacing only on the real dispatch path (e.g. a
    // ProxyAgent), which MSW interception doesn't exercise. Guard the headers we
    // actually hand to fetch via the beforeRequest hook.
    server.use(
      http.post(`${baseUrl}/Catalog_X`, () =>
        HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' }, { status: 201 }),
      ),
    )
    let outgoing: Record<string, string> | undefined
    const c = new ODataV3Client({
      baseUrl,
      auth,
      serverTimezone: 'Europe/Moscow',
      metadataIndex,
      hooks: {
        beforeRequest: (req) => {
          outgoing = req.headers
        },
      },
    })
    await c.transportPost(`${baseUrl}/Catalog_X`, { Code: 'X' }, NO_CALL_OPTIONS, 'Catalog_X')
    const keys = Object.keys(outgoing ?? {}).map((k) => k.toLowerCase())
    expect(keys).not.toContain('content-length')
    expect(keys).toContain('content-type')
  })

  it('strips a caller-supplied Content-Length on a body write', async () => {
    // A user `withHeader('content-length', ...)` must not survive onto a body
    // write — it is the exact forbidden header undici can reject.
    server.use(
      http.patch(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' }, { status: 200 }),
      ),
    )
    let outgoing: Record<string, string> | undefined
    const c = new ODataV3Client({
      baseUrl,
      auth,
      serverTimezone: 'Europe/Moscow',
      metadataIndex,
      hooks: {
        beforeRequest: (req) => {
          outgoing = req.headers
        },
      },
    })
    await c
      .entity('Catalog_X', '00000000-0000-0000-0000-00000000000a')
      .withHeader('content-length', '999')
      .patch({ Code: 'Y' })
    const keys = Object.keys(outgoing ?? {}).map((k) => k.toLowerCase())
    expect(keys).not.toContain('content-length')
  })

  it('withHeader merges case-insensitively (user override wins, no duplicates)', async () => {
    const received: { current: { allHeaders: Record<string, string> } | null } = { current: null }
    server.use(
      http.patch(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, ({ request }) => {
        const all: Record<string, string> = {}
        request.headers.forEach((v, k) => {
          all[k] = v
        })
        received.current = { allHeaders: all }
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1', Code: 'Y' }, { status: 200 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await c
      .entity('Catalog_X', '00000000-0000-0000-0000-00000000000a')
      .withHeader('authorization', 'Bearer custom-token')
      .patch({ Code: 'Y' })

    expect(received.current).not.toBeNull()
    expect(received.current?.allHeaders?.authorization).toBe('Bearer custom-token')
  })

  it('withHeader cannot override library-managed Content-Type on write', async () => {
    const received: { current: { ct: string | null } | null } = { current: null }
    server.use(
      http.patch(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, ({ request }) => {
        received.current = { ct: request.headers.get('content-type') }
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1', Code: 'Y' }, { status: 200 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await c
      .entity('Catalog_X', '00000000-0000-0000-0000-00000000000a')
      .withHeader('content-type', 'text/plain')
      .patch({ Code: 'Y' })
    expect(received.current?.ct).toBe('application/json')
  })
})

describe('transport write — transformToWire integration', () => {
  const metadataIndex: MetadataIndex = {
    schemaNamespace: 'StandardODATA',
    schemas: {
      Document_X: {
        properties: {
          Ref_Key: { type: 'Edm.Guid', nullable: false },
          Date: { type: 'Edm.DateTime', nullable: true },
          Товары: { type: 'Collection(StandardODATA.Document_X_Товары_RowType)', nullable: true },
        },
      },
      Document_X_Товары_RowType: {
        properties: {
          Срок: { type: 'Edm.DateTime', nullable: true },
          Кол: { type: 'Edm.Int64', nullable: true },
        },
      },
    },
    entitySetToType: { Document_X: 'Document_X' },
  }

  it('serializes Date instance to naive ISO in server tz on PATCH', async () => {
    let capturedBody: unknown
    server.use(
      http.patch(/Document_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async ({ request }) => {
        capturedBody = await request.json()
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1', Date: '2025-03-15T15:00:00' })
      }),
    )
    const client = new ODataV3Client({
      baseUrl,
      serverTimezone: 'Europe/Moscow',
      auth,
      metadataIndex,
    })
    await client
      .entity('Document_X', '00000000-0000-0000-0000-00000000000a')
      .patch({ Date: new Date('2025-03-15T12:00:00Z') })
    // 12:00 UTC + 3h Moscow tz = 15:00 local naive
    expect(capturedBody).toMatchObject({ Date: '2025-03-15T15:00:00' })
  })

  it('serializes null Date to ONEC_EMPTY_DATE sentinel', async () => {
    let capturedBody: unknown
    server.use(
      http.patch(/Document_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async ({ request }) => {
        capturedBody = await request.json()
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' })
      }),
    )
    const client = new ODataV3Client({
      baseUrl,
      serverTimezone: 'Europe/Moscow',
      auth,
      metadataIndex,
    })
    await client.entity('Document_X', '00000000-0000-0000-0000-00000000000a').patch({ Date: null })
    expect(capturedBody).toMatchObject({ Date: '0001-01-01T00:00:00' })
  })

  it('converts Date in tabular rows by the row schema', async () => {
    let capturedBody: unknown
    server.use(
      http.post(/Document_X$/, async ({ request }) => {
        capturedBody = await request.json()
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' }, { status: 201 })
      }),
    )
    const client = new ODataV3Client({ baseUrl, serverTimezone: 'Europe/Moscow', auth, metadataIndex })
    await client.entity('Document_X').create({
      Date: new Date('2025-03-15T12:00:00Z'),
      Товары: [{ Срок: new Date('2025-06-01T00:00:00Z'), Кол: 2 }],
    })
    expect(capturedBody).toMatchObject({
      Date: '2025-03-15T15:00:00',
      // Кол is an Edm.Int64: written as the decimal string 1С takes (#368).
      Товары: [{ Срок: '2025-06-01T03:00:00', Кол: '2' }],
    })
  })

  it('writes a OneCDateTime and the wire text as given; dateMode is refused (#368)', async () => {
    let capturedBody: unknown
    server.use(
      http.patch(/Document_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async ({ request }) => {
        capturedBody = await request.json()
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' })
      }),
    )
    const client = new ODataV3Client({ baseUrl, serverTimezone: 'Europe/Moscow', auth, metadataIndex })
    await client
      .entity('Document_X', '00000000-0000-0000-0000-00000000000a')
      .patch({ Date: OneCDateTime.of(2025, 3, 15, 12), Товары: [{ Срок: '2025-06-01T00:00:00' }] })
    expect(capturedBody).toMatchObject({ Date: '2025-03-15T12:00:00', Товары: [{ Срок: '2025-06-01T00:00:00' }] })
    expect(
      () =>
        new ODataV3Client({
          baseUrl,
          serverTimezone: 'Europe/Moscow',
          auth,
          metadataIndex,
          shape: { dateMode: 'string' } as never,
        }),
    ).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', argument: 'opts.shape.dateMode' }))
  })

  // 0.14 (#367): no type is guessed for what the schema does not hold — refused before any request.
  it('refuses a write to an entity set missing from the loaded index', async () => {
    const client = new ODataV3Client({ baseUrl, serverTimezone: 'Europe/Moscow', auth, metadataIndex })
    const err = await client
      .entity('Document_New', '00000000-0000-0000-0000-00000000000a')
      .patch({ Date: new Date('2025-03-15T12:00:00Z') })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('entitySet')
  })

  it('refuses a field missing from the schema by its name', async () => {
    const client = new ODataV3Client({ baseUrl, serverTimezone: 'Europe/Moscow', auth, metadataIndex })
    const err = await client
      .entity('Document_X', '00000000-0000-0000-0000-00000000000a')
      .patch({ НоваяДата: new Date('2025-03-15T12:00:00Z') })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('НоваяДата')
  })
})

describe('transport write — bigint serialization', () => {
  const int64Index: MetadataIndex = {
    schemaNamespace: 'StandardODATA',
    schemas: {
      Document_X: {
        properties: {
          Ref_Key: { type: 'Edm.Guid', nullable: false },
          BigNum: { type: 'Edm.Int64', nullable: true },
        },
      },
    },
    entitySetToType: { Document_X: 'Document_X' },
  }

  it('serializes bigint as the wire string WITH a loaded index (int64Mode bigint round-trip)', async () => {
    let rawBody: string | undefined
    server.use(
      http.patch(/Document_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async ({ request }) => {
        rawBody = await request.text()
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' })
      }),
    )
    const client = new ODataV3Client({
      baseUrl,
      serverTimezone: 'Europe/Moscow',
      auth,
      metadataIndex: int64Index,
      // What a write sends must read back under the client's shape (#368): past 2^53 that is int64Mode 'bigint'.
      shape: { int64Mode: 'bigint' },
    })
    // Was: TypeError from JSON.stringify — bigint round-trip impossible.
    await client.entity('Document_X', '00000000-0000-0000-0000-00000000000a').patch({ BigNum: 9223372036854775807n })
    expect(JSON.parse(rawBody ?? '')).toEqual({ BigNum: '9223372036854775807' })
    // Past 64 bits it is no Edm.Int64: refused by its path before any request (#368).
    await expect(
      client.entity('Document_X', '00000000-0000-0000-0000-00000000000a').patch({ BigNum: 2n ** 63n }),
    ).rejects.toThrow(expect.objectContaining({ argument: 'BigNum' }))
  })
})
