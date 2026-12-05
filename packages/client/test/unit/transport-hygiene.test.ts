import { inspect } from 'node:util'
import {
  BasicAuth,
  HTTPError,
  InvalidArgumentError,
  NetworkError,
  ODataV3Client,
  type RetryPolicy,
  TimeoutError,
} from '@1c-odata/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { credentialScrub, REDACTED } from '../../src/http/secrets.js'
import { request, requestStream } from '../../src/http/transport.js'
import { testIndex, withCommonSets } from '../fixtures/schema.js'

const base = 'http://1c.test/odata/standard.odata'
// Non-ASCII, `/`, `&`, `>`: every spelling the scrub knows differs from the plain one.
const PASSWORD = 'Пароль/&пw?>'
const auth = BasicAuth({ username: 'robot', password: PASSWORD })
const token = auth.header.slice('Basic '.length)
const decoded = `robot:${PASSWORD}`
const GUID = '11111111-2222-3333-4444-555555555555'
/** Catalog_X with a storage `Файл` — the set every request of this file goes to. */
const metadataIndex = testIndex(
  withCommonSets({
    sets: {
      Catalog_X: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Code: 'Edm.String',
        Файл: 'Edm.Stream',
        Файл_Base64Data: 'Edm.Binary',
        Файл_Type: 'Edm.String',
      },
    },
  }),
)
// The password as a JSON encoder escaping for HTML (System.Text.Json) and as an HTML encoder write it.
const PASSWORD_JSON_U = '\\u041F\\u0430\\u0440\\u043E\\u043B\\u044C\\u002F\\u0026\\u043Fw?\\u003E'
const PASSWORD_HTML_NAMED = 'Пароль/&amp;пw?&gt;'
const PASSWORD_HTML_HEX = '&#x41F;&#x430;&#x440;&#x43E;&#x43B;&#x44C;&#x2F;&#x26;&#x43F;w?&#x3E;'

/** Every form a credential of `auth` may take in an error's text. */
const leaks = [
  auth.header,
  token,
  decoded,
  PASSWORD,
  token.replaceAll('/', '\\/'),
  PASSWORD_JSON_U,
  PASSWORD_HTML_NAMED,
  PASSWORD_HTML_HEX,
]

it('the fixture token holds a "/", so its escaped spelling is a spelling of its own', () => {
  expect(token).toContain('/')
})

function expectClean(text: string | undefined): void {
  expect(text).toBeDefined()
  for (const leak of leaks) expect(text).not.toContain(leak)
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>

function client(fetch: FetchFn | undefined, extra: Record<string, unknown> = {}): ODataV3Client {
  return new ODataV3Client({
    baseUrl: base,
    auth,
    serverTimezone: 'Europe/Moscow',
    metadataIndex,
    ...(fetch !== undefined ? { fetch } : {}),
    ...extra,
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('ClientOptions.fetch (#360)', () => {
  it('sends every request with the given fetch, never globalThis.fetch', async () => {
    const global = vi.spyOn(globalThis, 'fetch')
    const calls: { url: string; init: RequestInit }[] = []
    const fetch: FetchFn = async (url, init) => {
      calls.push({ url, init })
      return Response.json({ value: [{ Code: '1' }] })
    }
    const res = await client(fetch).query('Catalog_X').get()
    expect(res.value).toEqual([{ Code: '1' }])
    expect(global).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url.startsWith(`${base}/Catalog_X`)).toBe(true)
    expect(calls[0]?.init.method).toBe('GET')
    expect((calls[0]?.init.headers as Record<string, string> | undefined)?.Authorization).toBe(auth.header)
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal)
  })

  it('reads globalThis.fetch at each request when none is given', async () => {
    const c = client(undefined)
    const stub = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ value: [] }))
    await c.query('Catalog_X').get()
    expect(stub).toHaveBeenCalledOnce()
  })

  it('carries the given fetch into writes, raw() and readStream', async () => {
    const methods: string[] = []
    const fetch: FetchFn = async (_url, init) => {
      methods.push(String(init.method))
      return init.method === 'POST'
        ? Response.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' }, { status: 201 })
        : new Response('{}')
    }
    const c = client(fetch)
    await c.entity('Catalog_X').create({ Code: '1' })
    await c.query('Catalog_X').raw()
    const stream = await c.entity('Catalog_X', GUID).readStream('Файл')
    await new Response(stream.body).text()
    expect(methods).toEqual(['POST', 'GET', 'GET'])
  })

  it('takes what the fetch throws for a network failure, retried by the policy', async () => {
    let attempts = 0
    const fetch: FetchFn = async () => {
      attempts++
      if (attempts === 1) throw new TypeError('fetch failed')
      return Response.json({ value: [] })
    }
    const retry: RetryPolicy = {
      maxRetries: 1,
      retryableStatuses: [503],
      retryableMethods: ['GET'],
      initialDelayMs: 0,
      maxDelayMs: 0,
      backoffMultiplier: 1,
      jitter: 'none',
    }
    await client(fetch, { retry }).query('Catalog_X').get()
    expect(attempts).toBe(2)
    const err = await client(async () => Promise.reject(new TypeError('fetch failed')))
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NetworkError)
  })

  it('bounds the given fetch by the timeout through init.signal', async () => {
    const fetch: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    const err = await client(fetch, { timeout: 20 })
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
  })

  it('keeps the client fetch over one an untyped call carries', async () => {
    const fetch = vi.fn<FetchFn>(async () => Response.json({ value: [] }))
    const global = vi.spyOn(globalThis, 'fetch')
    await client(fetch)
      .query('Catalog_X')
      .get({ fetch: undefined } as unknown as Parameters<ReturnType<ODataV3Client['query']>['get']>[0])
    expect(fetch).toHaveBeenCalledOnce()
    expect(global).not.toHaveBeenCalled()
  })

  it('refuses what the fetch resolves to that is no Response, never retried', async () => {
    let attempts = 0
    const fetch = (async () => {
      attempts++
      return undefined
    }) as unknown as FetchFn
    const retry: RetryPolicy = {
      maxRetries: 2,
      retryableStatuses: [503],
      retryableMethods: ['GET'],
      initialDelayMs: 0,
      maxDelayMs: 0,
      backoffMultiplier: 1,
      jitter: 'none',
    }
    const err = await client(fetch, { retry })
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('fetch')
    expect(attempts).toBe(1)
  })

  it('refuses a fetch result lacking the Response methods the client reads', async () => {
    const half = { status: 200, text: async () => '{}', headers: { forEach: () => {} } }
    const err = await client(async () => half as unknown as Response)
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)
    expect((err as InvalidArgumentError).argument).toBe('fetch')
  })

  it('tells a timeout by the request signal, whatever the fetch did to init', async () => {
    const fetch: FetchFn = (_url, init) => {
      const signal = init.signal
      delete init.signal
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    const err = await client(fetch, { timeout: 20 })
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
  })

  it('keeps the schema options an options object answers through its prototype', () => {
    const index = {
      schemaNamespace: 'StandardODATA',
      entitySetToType: {},
      schemas: {},
    } as unknown as import('@1c-odata/client').MetadataIndex
    class Opts {
      baseUrl = base
      auth = auth
      serverTimezone = 'Europe/Moscow'
      get metadataIndex() {
        return index
      }
      get validateOnWrite() {
        return true
      }
    }
    const c = new ODataV3Client(new Opts())
    expect(c.metadataIndex).toBe(index)
  })

  it('refuses a fetch that is no function, at construction and at the transport', async () => {
    expect(() => client('fetch' as unknown as FetchFn)).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', argument: 'opts.fetch' }),
    )
    const err = await request(
      { method: 'GET', url: `${base}/X`, headers: {} },
      {
        fetch: {} as unknown as FetchFn,
      },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('fetch')
  })
})

describe('a signal that is no AbortSignal is refused before the timer starts (#356)', () => {
  it('refuses the client signal at construction', () => {
    expect(() => client(undefined, { signal: 'stop' })).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', argument: 'opts.signal' }),
    )
  })

  it('refuses a per-call signal with no timer left running', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<FetchFn>()
    const err = await client(fetch, { timeout: 60_000 })
      .query('Catalog_X')
      .get({ signal: { aborted: false } as unknown as AbortSignal })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('signal')
    expect(vi.getTimerCount()).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('refuses an object that only looks like a signal', async () => {
    vi.useFakeTimers()
    const err = await client(vi.fn<FetchFn>(), { timeout: 60_000 })
      .query('Catalog_X')
      .get({ signal: Object.create(AbortSignal.prototype) as AbortSignal })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refuses a transport-level client signal by its own name', async () => {
    const err = await request(
      { method: 'GET', url: `${base}/X`, headers: {} },
      { signal: 'x' as unknown as AbortSignal, timeout: 1000 },
    ).catch((e: unknown) => e)
    expect((err as InvalidArgumentError).argument).toBe('opts.signal')
  })
})

describe('the Authorization header is out of sight of whatever prints the client (#360)', () => {
  it('is in no inspect, JSON or key listing of the client', () => {
    const c = client(async () => Response.json({}), { hooks: {}, timeout: 1000 })
    const shown = inspect(c, { showHidden: true, depth: Number.POSITIVE_INFINITY, getters: true })
    expectClean(shown)
    expectClean(JSON.stringify(c))
    const own = Reflect.ownKeys(c).map((k) => inspect((c as unknown as Record<PropertyKey, unknown>)[k], { depth: 9 }))
    for (const text of own) expectClean(text)
  })

  it('still sends it', async () => {
    let sent: string | undefined
    await client(async (_url, init) => {
      sent = (init.headers as Record<string, string>).Authorization
      return Response.json({ value: [] })
    })
      .query('Catalog_X')
      .get()
    expect(sent).toBe(auth.header)
  })
})

describe('the credentials sent are scrubbed out of the errors (#360)', () => {
  const echoPage = [
    '<html><body>Bad gateway. Request headers:',
    `Authorization: ${auth.header}; token ${token.replaceAll('/', '\\/')}; user ${decoded};`,
    `pass ${PASSWORD_HTML_NAMED} / ${PASSWORD_HTML_HEX} / ${PASSWORD_JSON_U}; login robot</body></html>`,
  ].join(' ')

  it('from an echoing proxy page: message and rawBody', async () => {
    const err = (await client(
      async () => new Response(echoPage, { status: 502, headers: { 'content-type': 'text/html' } }),
    )
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect(err).toBeInstanceOf(HTTPError)
    expect(err.status).toBe(502)
    expectClean(err.message)
    expectClean(err.rawBody)
    expect(err.rawBody).toContain(REDACTED)
    // The user name alone is no secret.
    expect(err.rawBody).toContain('robot')
  })

  it('from an OData envelope: message, odata and statusText', async () => {
    const body = JSON.stringify({ 'odata.error': { code: '-1', message: { lang: 'ru', value: `Отказ: ${decoded}` } } })
    const err = (await client(
      async () =>
        new Response(body, {
          status: 500,
          statusText: `Echo ${token}`,
          headers: { 'content-type': 'application/json' },
        }),
    )
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect(err.name).toBe('BusinessError')
    expectClean(err.message)
    expectClean(err.odata?.message)
    expectClean(err.statusText)
  })

  it('from an XML envelope whose entities spell the password', async () => {
    const xml = `<?xml version="1.0"?><m:error xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata"><m:code>20</m:code><m:message>pw &#x41F;ароль&#x2F;&amp;пw?&gt;</m:message></m:error>`
    const err = (await client(
      async () => new Response(xml, { status: 401, headers: { 'content-type': 'application/xml' } }),
    )
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect(err.name).toBe('PermissionError')
    expectClean(err.message)
    expectClean(err.odata?.message)
  })

  it('from a NetworkError message, the cause left as it is', async () => {
    const cause = new Error(`proxy refused ${auth.header}`)
    const err = (await client(async () => Promise.reject(new TypeError('fetch failed', { cause })))
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as NetworkError
    expect(err).toBeInstanceOf(NetworkError)
    expectClean(err.message)
    expect(err.message).toContain(REDACTED)
    expect(err.cause).toBeInstanceOf(TypeError)
  })

  it('on a streamed read', async () => {
    const err = (await client(
      async () => new Response(echoPage, { status: 502, headers: { 'content-type': 'text/html' } }),
    )
      .entity('Catalog_X', GUID)
      .readStream('Файл')
      .catch((e: unknown) => e)) as HTTPError
    expect(err).toBeInstanceOf(HTTPError)
    expectClean(err.message)
    expectClean(err.rawBody)
  })

  it('parses an envelope whose words the password is (error, message)', async () => {
    for (const password of ['error', 'message', 'odata.error']) {
      const own = BasicAuth({ username: 'robot', password })
      const body = JSON.stringify({ 'odata.error': { code: '-1', message: { lang: 'ru', value: 'Отказ' } } })
      const err = (await new ODataV3Client({
        baseUrl: base,
        auth: own,
        serverTimezone: 'Europe/Moscow',
        metadataIndex,
        fetch: async () => new Response(body, { status: 500, headers: { 'content-type': 'application/json' } }),
      })
        .query('Catalog_X')
        .get()
        .catch((e: unknown) => e)) as HTTPError
      expect(err.name).toBe('BusinessError')
      expect(err.code).toBe('-1')
    }
  })

  it('from the content-type a no-envelope message quotes', async () => {
    const err = (await client(
      async () =>
        new Response('down', { status: 502, headers: { 'content-type': `text/plain; echo="${auth.header}"` } }),
    )
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect(err.errorFormat).toBe('none')
    expectClean(err.message)
  })

  it('from the JSON parser error kept as the cause', async () => {
    const err = (await client(
      async () =>
        new Response(`${auth.header} is not json`, { status: 400, headers: { 'content-type': 'application/json' } }),
    )
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect(err.cause).toBeInstanceOf(SyntaxError)
    expectClean((err.cause as SyntaxError).message)
  })

  it('with the headers as sent, whatever the fetch did to them afterwards', async () => {
    const err = (await client(async (_url, init) => {
      delete (init.headers as Record<string, string>).Authorization
      return new Response(`echo ${auth.header}`, { status: 400 })
    })
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expectClean(err.rawBody)
  })

  it('each of several Authorization values a Headers object joined', async () => {
    const other = BasicAuth({ username: 'svc', password: 'second-secret' })
    const err = (await requestStream(
      { method: 'GET', url: `${base}/X`, headers: {} },
      {
        hooks: {
          beforeRequest: (req) => {
            const headers = new Headers([['Authorization', auth.header]])
            headers.append('Authorization', other.header)
            return { ...req, headers: headers as unknown as Record<string, string> }
          },
        },
        fetch: async () => new Response(`echo ${other.header} svc:second-secret ${decoded}`, { status: 400 }),
      },
    ).catch((e: unknown) => e)) as HTTPError
    expectClean(err.rawBody)
    expect(err.rawBody).not.toContain(other.header)
    expect(err.rawBody).not.toContain('second-secret')
  })

  it('in JSON.stringify and &apos; spellings of a password', async () => {
    const quoted = BasicAuth({ username: 'robot', password: `pa"ss\\it's` })
    const echo = `${JSON.stringify({ title: 'Bad gateway', password: `pa"ss\\it's` })} <p>pa&quot;ss\\it&apos;s</p>`
    const err = (await new ODataV3Client({
      baseUrl: base,
      auth: quoted,
      serverTimezone: 'Europe/Moscow',
      metadataIndex,
      fetch: async () => new Response(echo, { status: 502, headers: { 'content-type': 'application/problem+json' } }),
    })
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect(err.rawBody).not.toContain('pa\\"ss')
    expect(err.rawBody).not.toContain('it&apos;s')
    expect(err.rawBody?.match(/\[redacted\]/g)).toHaveLength(2)
  })

  it('quotes nothing of a non-JSON body that carried credentials in the parser cause', async () => {
    const err = (await client(
      async () =>
        new Response(`${auth.header}${'x'.repeat(40)}`, {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    )
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect((err.cause as SyntaxError).message).not.toContain(token.slice(0, 8))
  })

  it('classifies an envelope by the code as sent, even where it is a credential', async () => {
    const body = JSON.stringify({ 'odata.error': { code: '-1', message: { lang: 'ru', value: 'Отказ' } } })
    const err = await request(
      { method: 'GET', url: `${base}/X`, headers: { Authorization: '-1' } },
      { fetch: async () => new Response(body, { status: 500, headers: { 'content-type': 'application/json' } }) },
    ).catch((e: unknown) => e)
    expect((err as HTTPError).name).toBe('BusinessError')
  })

  it('still recognizes the IIS Invalid URL page where the password is a word of it', async () => {
    const page =
      '<html><head><title>Bad Request - Invalid URL</title></head><body>HTTP Error 400. The request URL is invalid.</body></html>'
    const err = (await new ODataV3Client({
      baseUrl: base,
      auth: BasicAuth({ username: 'robot', password: 'html' }),
      serverTimezone: 'Europe/Moscow',
      metadataIndex,
      fetch: async () => new Response(page, { status: 400, headers: { 'content-type': 'text/html' } }),
    })
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)) as HTTPError
    expect(err.message).toContain('IIS rejected the request URL')
  })

  it('scrubs the header a beforeRequest hook sent, not the one it replaced', async () => {
    const other = BasicAuth({ username: 'svc', password: 'another-secret' })
    const err = (await requestStream(
      { method: 'GET', url: `${base}/X`, headers: { Authorization: auth.header } },
      {
        hooks: {
          beforeRequest: (req) => ({
            ...req,
            headers: [['authorization', other.header]] as unknown as Record<string, string>,
          }),
        },
        fetch: async () => new Response(`echo ${other.header} svc:another-secret`, { status: 400 }),
      },
    ).catch((e: unknown) => e)) as HTTPError
    expect(err.rawBody).not.toContain(other.header)
    expect(err.rawBody).not.toContain('another-secret')
  })
})

describe('credentialScrub', () => {
  it('scrubs nothing without a header', () => {
    expect(credentialScrub([])('Basic abc')).toBe('Basic abc')
  })

  it('leaves a password shorter than 4 characters alone, but never the header or user:password', () => {
    const short = BasicAuth({ username: 'u', password: 'abc' })
    const scrub = credentialScrub([short.header])
    expect(scrub('abc')).toBe('abc')
    expect(scrub(`x ${short.header} u:abc`)).toBe(`x ${REDACTED} ${REDACTED}`)
    // A pair shorter than 4 characters too; an empty password has no pair to hide.
    expect(credentialScrub([BasicAuth({ username: 'u', password: 'p' }).header])('a u:p b')).toBe(`a ${REDACTED} b`)
    expect(credentialScrub([BasicAuth({ username: 'u', password: '' }).header])('a u: b')).toBe('a u: b')
  })

  it('replaces the longest form whole, never nesting a marker', () => {
    const scrub = credentialScrub([auth.header])
    expect(scrub(`[${auth.header}]`)).toBe(`[${REDACTED}]`)
  })

  it('scrubs a token after the scheme whatever its length', () => {
    expect(credentialScrub(['Bearer x'])('h=Bearer x t=x')).toBe(`h=${REDACTED} t=${REDACTED}`)
  })

  it('handles a scheme other than Basic: the value and its token', () => {
    const scrub = credentialScrub(['Bearer abc.def.ghi'])
    expect(scrub('h=Bearer abc.def.ghi t=abc.def.ghi')).toBe(`h=${REDACTED} t=${REDACTED}`)
  })
})
