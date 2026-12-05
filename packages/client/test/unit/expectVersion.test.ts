import {
  BasicAuth,
  ConcurrencyError,
  DEFAULT_RETRY_POLICY,
  HTTPError,
  ODataV3Client,
  type RetryPolicy,
} from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { testIndex, withCommonSets } from '../fixtures/schema.js'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const baseUrl = 'http://example.test/odata'
const auth = BasicAuth({ username: 'u', password: 'p' })
const metadataIndex = testIndex(
  withCommonSets({
    sets: {
      Catalog_X: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        DataVersion: 'Edm.String',
        DeletionMark: 'Edm.Boolean',
        Code: 'Edm.String',
        Файл: 'Edm.Stream',
        Файл_Base64Data: 'Edm.Binary',
        Файл_Type: 'Edm.String',
        ФайлХранилище: 'Edm.Stream',
        ФайлХранилище_Base64Data: 'Edm.Binary',
        ФайлХранилище_Type: 'Edm.String',
      },
      InformationRegister_Курсы: { Валюта_Key: 'Edm.Guid', Курс: 'Edm.Double' },
    },
  }),
)

describe('V3EntityHandle expectVersion option', () => {
  it('proceeds with PATCH when server DataVersion matches', async () => {
    let patchHit = false
    server.use(
      // NOTE: regex matcher — MSW's path-to-regexp interprets `(` in string
      // templates as parameter syntax, so a string template never matches a
      // URL containing parens (e.g. `Catalog_X(guid'00000000-0000-0000-0000-00000000000a')`).
      http.get(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({
          'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
          Ref_Key: '00000000-0000-0000-0000-0000000000a1',
          DataVersion: 'v1',
          Code: 'OLD',
        }),
      ),
      http.patch(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async () => {
        patchHit = true
        return HttpResponse.json({
          'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
          Ref_Key: '00000000-0000-0000-0000-0000000000a1',
          DataVersion: 'v2',
          Code: 'NEW',
        })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const r = await c
      .entity<{ Ref_Key: string; DataVersion: string; Code: string }>(
        'Catalog_X',
        '00000000-0000-0000-0000-00000000000a',
      )
      .patch({ Code: 'NEW' }, { expectVersion: 'v1' })
    expect(patchHit).toBe(true)
    expect(r.Code).toBe('NEW')
    expect(r.DataVersion).toBe('v2')
  })

  it('throws ConcurrencyError when DataVersion mismatches; PATCH never runs', async () => {
    let patchHit = false
    server.use(
      http.get(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({
          'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
          Ref_Key: '00000000-0000-0000-0000-0000000000a1',
          DataVersion: 'v3',
          Code: 'OLD',
        }),
      ),
      http.patch(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async () => {
        patchHit = true
        return HttpResponse.json({})
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const err = await c
      .entity('Catalog_X', '00000000-0000-0000-0000-00000000000a')
      .patch({ Code: 'NEW' }, { expectVersion: 'v1' })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(err).toBeInstanceOf(ConcurrencyError)
    // Compared versions are exposed as structured fields, not just in the message.
    expect((err as ConcurrencyError).expectedVersion).toBe('v1')
    expect((err as ConcurrencyError).actualVersion).toBe('v3')
    expect(patchHit).toBe(false)
  })

  it('PUT honors expectVersion: throws on mismatch, PUT never runs', async () => {
    let putHit = false
    server.use(
      http.get(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({
          'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
          Ref_Key: '00000000-0000-0000-0000-0000000000a1',
          DataVersion: 'vSERVER',
          Code: 'OLD',
        }),
      ),
      http.put(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async () => {
        putHit = true
        return HttpResponse.json({})
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await expect(
      c
        .entity<{ Ref_Key: string; DataVersion: string; Code: string }>(
          'Catalog_X',
          '00000000-0000-0000-0000-00000000000a',
        )
        .put(
          { Ref_Key: '00000000-0000-0000-0000-0000000000a1', DataVersion: 'vSERVER', Code: 'NEW' },
          { expectVersion: 'vCLIENT' },
        ),
    ).rejects.toBeInstanceOf(ConcurrencyError)
    expect(putHit).toBe(false)
  })

  it('DELETE honors expectVersion: throws on mismatch, DELETE never runs', async () => {
    let deleteHit = false
    server.use(
      http.get(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({
          'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
          Ref_Key: '00000000-0000-0000-0000-0000000000a1',
          DataVersion: 'vSERVER',
        }),
      ),
      http.delete(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async () => {
        deleteHit = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await expect(
      c.entity('Catalog_X', '00000000-0000-0000-0000-00000000000a').delete({ expectVersion: 'vCLIENT' }),
    ).rejects.toBeInstanceOf(ConcurrencyError)
    expect(deleteHit).toBe(false)
  })

  it('writeStream honors expectVersion: throws on mismatch, PATCH never runs', async () => {
    let patchHit = false
    server.use(
      http.get(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({
          'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
          Ref_Key: '00000000-0000-0000-0000-0000000000a1',
          DataVersion: 'vSERVER',
        }),
      ),
      http.patch(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, async () => {
        patchHit = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await expect(
      c
        .entity('Catalog_X', '00000000-0000-0000-0000-00000000000a')
        .writeStream(
          'ФайлХранилище',
          { contentType: 'image/png', base64Data: 'aGVsbG8=' },
          { expectVersion: 'vCLIENT' },
        ),
    ).rejects.toBeInstanceOf(ConcurrencyError)
    expect(patchHit).toBe(false)
  })
})

// #319: a write guarded by `expectVersion` makes ONE attempt — a retry would re-send it after a pause in which
// another client may have changed the record, unchecked. The version read before it retries like any GET.
describe('expectVersion — the guarded write is never retried', () => {
  const key = '00000000-0000-0000-0000-00000000000a'
  const entityUrl = /Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)$/
  const versionReply = () =>
    HttpResponse.json({
      'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
      Ref_Key: key,
      DataVersion: 'v1',
    })
  const unavailable = () => new HttpResponse('Service Unavailable', { status: 503 })
  /** The default policy with no pause, so a retry that does happen costs the test nothing. */
  const noPause: RetryPolicy = { ...DEFAULT_RETRY_POLICY, initialDelayMs: 0, maxDelayMs: 0 }

  /** Requests seen, by method. */
  const counted = () => ({ GET: 0, PATCH: 0, PUT: 0, DELETE: 0 })

  it('PATCH answered 503 under DEFAULT_RETRY_POLICY: one PATCH, the HTTPError 503 reaches the caller', async () => {
    const hits = counted()
    server.use(
      http.get(entityUrl, () => {
        hits.GET++
        return versionReply()
      }),
      http.patch(entityUrl, () => {
        hits.PATCH++
        return unavailable()
      }),
    )
    const c = new ODataV3Client({
      baseUrl,
      auth,
      serverTimezone: 'Europe/Moscow',
      metadataIndex,
      retry: DEFAULT_RETRY_POLICY,
    })
    const err = await c
      .entity('Catalog_X', key)
      .patch({ Code: 'NEW' }, { expectVersion: 'v1' })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(err).toBeInstanceOf(HTTPError)
    expect(err).not.toBeInstanceOf(ConcurrencyError)
    expect((err as HTTPError).status).toBe(503)
    expect(hits).toMatchObject({ GET: 1, PATCH: 1 })
  })

  it('without expectVersion the same PATCH is retried as before', async () => {
    const hits = counted()
    server.use(
      http.patch(entityUrl, () => {
        hits.PATCH++
        return hits.PATCH === 1
          ? unavailable()
          : HttpResponse.json({ 'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`, Ref_Key: key })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex, retry: noPause })
    await c.entity('Catalog_X', key).patch({ Code: 'NEW' })
    expect(hits.PATCH).toBe(2)
  })

  it('a retry policy passed with the call does not bring the retry back: one PUT', async () => {
    const hits = counted()
    server.use(
      http.get(entityUrl, () => {
        hits.GET++
        return versionReply()
      }),
      http.put(entityUrl, () => {
        hits.PUT++
        return unavailable()
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await expect(
      c.entity('Catalog_X', key).put({ Code: 'NEW' }, { expectVersion: 'v1', retry: noPause }),
    ).rejects.toMatchObject({ status: 503 })
    expect(hits).toMatchObject({ GET: 1, PUT: 1 })
  })

  it('DELETE and writeStream make one attempt too', async () => {
    const hits = counted()
    server.use(
      http.get(entityUrl, () => {
        hits.GET++
        return versionReply()
      }),
      http.delete(entityUrl, () => {
        hits.DELETE++
        return unavailable()
      }),
      http.patch(entityUrl, () => {
        hits.PATCH++
        return unavailable()
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex, retry: noPause })
    const handle = c.entity('Catalog_X', key)
    await expect(handle.delete({ expectVersion: 'v1' })).rejects.toMatchObject({ status: 503 })
    await expect(
      handle.writeStream(
        'ФайлХранилище',
        { contentType: 'image/png', base64Data: 'aGVsbG8=' },
        { expectVersion: 'v1' },
      ),
    ).rejects.toMatchObject({ status: 503 })
    await expect(handle.markForDeletion({ expectVersion: 'v1' })).rejects.toMatchObject({ status: 503 })
    expect(hits).toMatchObject({ GET: 3, DELETE: 1, PATCH: 2 })
  })

  it("the write keeps the call's signal, an accessor on the options' prototype included", async () => {
    const controller = new AbortController()
    class Opts {
      expectVersion = 'v1'
      get signal() {
        return controller.signal
      }
    }
    const hits = counted()
    server.use(
      http.get(entityUrl, () => {
        hits.GET++
        return versionReply()
      }),
      // Aborted once the write is under way: a write that lost the signal would wait the pause out and succeed.
      http.patch(entityUrl, async () => {
        hits.PATCH++
        controller.abort()
        await new Promise((resolve) => setTimeout(resolve, 200))
        return HttpResponse.json({ Ref_Key: key })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await expect(c.entity('Catalog_X', key).patch({ Code: 'NEW' }, new Opts())).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(hits).toMatchObject({ GET: 1, PATCH: 1 })
  })

  it('a write without expectVersion reads its headers in the tick it was called, as before', async () => {
    const seen: (string | null)[] = []
    server.use(
      http.patch(entityUrl, ({ request }) => {
        seen.push(request.headers.get('x-mode'))
        return HttpResponse.json({ Ref_Key: key })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const handle = c.entity('Catalog_X', key).withHeader('X-Mode', 'first')
    const first = handle.patch({ Code: 'A' })
    handle.withHeader('X-Mode', 'second')
    await first
    expect(seen).toEqual(['first'])
  })

  it('the version read retries like any GET, then the write goes once', async () => {
    const hits = counted()
    server.use(
      http.get(entityUrl, () => {
        hits.GET++
        return hits.GET === 1 ? unavailable() : versionReply()
      }),
      http.patch(entityUrl, () => {
        hits.PATCH++
        return HttpResponse.json({ 'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`, Ref_Key: key })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex, retry: noPause })
    await c.entity('Catalog_X', key).patch({ Code: 'NEW' }, { expectVersion: 'v1' })
    expect(hits).toMatchObject({ GET: 2, PATCH: 1 })
  })
})

// #331: the requests a handle makes around its write carry what the write carries — its `withHeader()` headers —
// and the version read asks for `DataVersion` alone.
describe('expectVersion and writeStream — the handle headers and the version read', () => {
  const key = '00000000-0000-0000-0000-00000000000a'
  const entityUrl = /Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/
  const element = `${baseUrl}/$metadata#Catalog_X/@Element`

  it("the version read goes with the handle's headers and $select=DataVersion", async () => {
    const seen: { method: string; auth: string | null; mode: string | null; search: string }[] = []
    server.use(
      http.get(entityUrl, ({ request }) => {
        const url = new URL(request.url)
        seen.push({
          method: 'GET',
          auth: request.headers.get('authorization'),
          mode: request.headers.get('x-mode'),
          search: decodeURIComponent(url.search),
        })
        return HttpResponse.json({ 'odata.metadata': element, DataVersion: 'v1' })
      }),
      http.patch(entityUrl, ({ request }) => {
        seen.push({
          method: 'PATCH',
          auth: request.headers.get('authorization'),
          mode: request.headers.get('x-mode'),
          search: '',
        })
        return HttpResponse.json({ 'odata.metadata': element, Ref_Key: key })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const handle = c.entity('Catalog_X', key).withHeader('authorization', 'Bearer other').withHeader('X-Mode', 'first')
    const pending = handle.patch({ Code: 'NEW' }, { expectVersion: 'v1' })
    // A header set while the check is in flight reaches neither request: both go as the call found the handle.
    handle.withHeader('X-Mode', 'second')
    await pending
    expect(seen).toEqual([
      {
        method: 'GET',
        auth: 'Bearer other',
        mode: 'first',
        search: '?$format=application/json;odata=nometadata&$select=DataVersion',
      },
      { method: 'PATCH', auth: 'Bearer other', mode: 'first', search: '' },
    ])
  })

  it.each([
    ['put', (h: ReturnType<ODataV3Client['entity']>) => h.put({ Code: 'NEW' }, { expectVersion: 'v1' })],
    ['delete', (h: ReturnType<ODataV3Client['entity']>) => h.delete({ expectVersion: 'v1' })],
    [
      'writeStream',
      (h: ReturnType<ODataV3Client['entity']>) =>
        h.writeStream('ФайлХранилище', { contentType: 'image/png', base64Data: 'aGVsbG8=' }, { expectVersion: 'v1' }),
    ],
  ])('%s: the version read carries the handle headers too', async (_name, call) => {
    const gets: (string | null)[] = []
    server.use(
      http.get(entityUrl, ({ request }) => {
        gets.push(request.headers.get('authorization'))
        return HttpResponse.json({ 'odata.metadata': element, DataVersion: 'v1' })
      }),
      http.put(entityUrl, () => HttpResponse.json({ 'odata.metadata': element, Ref_Key: key })),
      http.patch(entityUrl, () => new HttpResponse(null, { status: 204 })),
      http.delete(entityUrl, () => new HttpResponse(null, { status: 204 })),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await call(c.entity('Catalog_X', key).withHeader('Authorization', 'Bearer other'))
    expect(gets).toEqual(['Bearer other'])
  })

  it("the version read keeps what the library manages on a read: the reply's Accept, no Content-Length", async () => {
    const gets: { accept: string | null; length: string | null }[] = []
    let patched = false
    server.use(
      http.get(entityUrl, ({ request }) => {
        gets.push({ accept: request.headers.get('accept'), length: request.headers.get('content-length') })
        return HttpResponse.json({ 'odata.metadata': element, DataVersion: 'v1' })
      }),
      http.patch(entityUrl, () => {
        patched = true
        return HttpResponse.json({ 'odata.metadata': element, Ref_Key: key })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await c
      .entity('Catalog_X', key)
      .withHeader('Accept', 'application/atom+xml')
      .withHeader('Content-Length', '5')
      .patch({ Code: 'NEW' }, { expectVersion: 'v1' })
    expect(gets).toEqual([{ accept: 'application/json;odata=nometadata', length: null }])
    expect(patched).toBe(true)
  })

  it('writeStream writes the content as it stood when called, whatever changes it during the check', async () => {
    let body: unknown
    server.use(
      http.get(entityUrl, async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return HttpResponse.json({ 'odata.metadata': element, DataVersion: 'v1' })
      }),
      http.patch(entityUrl, async ({ request }) => {
        body = await request.json()
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const input = { contentType: 'image/png', base64Data: 'QQ==' }
    const pending = c.entity('Catalog_X', key).writeStream('Файл', input, { expectVersion: 'v1' })
    input.contentType = 'text/plain'
    input.base64Data = 'Qg=='
    await pending
    expect(body).toEqual({ Файл_Type: 'image/png', Файл_Base64Data: 'QQ==' })
  })

  it("the write keeps the call's signal when the caller reuses the options object during the check", async () => {
    const first = new AbortController()
    const later = new AbortController()
    server.use(
      http.get(entityUrl, async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return HttpResponse.json({ 'odata.metadata': element, DataVersion: 'v1' })
      }),
      // Aborted once the write is under way: a write bound to the later signal would wait the pause out and succeed.
      http.patch(entityUrl, async () => {
        first.abort()
        await new Promise((resolve) => setTimeout(resolve, 200))
        return HttpResponse.json({ 'odata.metadata': element, Ref_Key: key })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const opts: { expectVersion: string; signal: AbortSignal } = { expectVersion: 'v1', signal: first.signal }
    const pending = c.entity('Catalog_X', key).patch({ Code: 'NEW' }, opts)
    opts.signal = later.signal
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('a DataVersion that is not a string counts as none: ConcurrencyError without actualVersion', async () => {
    server.use(http.get(entityUrl, () => HttpResponse.json({ 'odata.metadata': element, DataVersion: null })))
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const err = await c
      .entity('Catalog_X', key)
      .patch({ Code: 'NEW' }, { expectVersion: 'v1' })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(err).toBeInstanceOf(ConcurrencyError)
    expect((err as ConcurrencyError).expectedVersion).toBe('v1')
    expect((err as ConcurrencyError).actualVersion).toBeUndefined()
  })

  it('a type without DataVersion: 1С refuses the $select, the call fails with HTTPError 400 before the write', async () => {
    let patched = false
    // Matched on the set's prefix: the Cyrillic tail goes URL-encoded.
    const registerUrl = /InformationRegister_/
    server.use(
      // As 1С answers (checked live, УТ 11.5): 400 to the `$select`, the record itself to a GET without it.
      http.get(registerUrl, ({ request }) =>
        new URL(request.url).searchParams.get('$select') === 'DataVersion'
          ? HttpResponse.json(
              { 'odata.error': { code: '6', message: { lang: 'ru', value: 'Сегмент пути DataVersion не найден!' } } },
              { status: 400 },
            )
          : HttpResponse.json({ Валюта_Key: key, Курс: 1 }),
      ),
      http.patch(registerUrl, () => {
        patched = true
        return HttpResponse.json({})
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const err = await c
      .entity('InformationRegister_Курсы', { Валюта_Key: key })
      .patch({ Курс: 2 }, { expectVersion: 'v1' })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(err).toBeInstanceOf(HTTPError)
    expect(err).not.toBeInstanceOf(ConcurrencyError)
    expect((err as HTTPError).status).toBe(400)
    expect(patched).toBe(false)
  })
})
