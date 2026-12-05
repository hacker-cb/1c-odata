import {
  BasicAuth,
  DEFAULT_RETRY_POLICY,
  InvalidArgumentError,
  ODataV3Client,
  type RequestOptions,
  type RetryPolicy,
  TimeoutError,
} from '@1c-odata/client'
import { assertTimeout } from '@1c-odata/client/internal'
import { HttpResponse, http } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createMswServer } from '../fixtures/msw-server.js'
import { TEST_INDEX } from '../fixtures/schema.js'

const server = createMswServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const base = 'http://1c.test/odata/standard.odata'
const auth = BasicAuth({ username: 'u', password: 'p' })
const opts = { metadataIndex: TEST_INDEX, baseUrl: base, auth, serverTimezone: 'Europe/Moscow' }
const GUID = '00000000-0000-0000-0000-00000000000a'

/** What untyped code or a config may hand in where a timeout goes — none of it a usable one. */
const BAD: unknown[] = [
  Number.NaN,
  -1,
  -0.5,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  '30s',
  '30000',
  '',
  null,
  true,
  {},
  [30_000],
  30_000n,
]

function caught(fn: () => unknown): InvalidArgumentError {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(InvalidArgumentError)
    return e as InvalidArgumentError
  }
  throw new Error('expected InvalidArgumentError')
}

/** Every request to the test base answered and counted. */
function counted(status = 200): { calls: () => number } {
  let n = 0
  const answer = () => {
    n++
    return status === 200 ? HttpResponse.json({ value: [] }) : new HttpResponse('down', { status })
  }
  server.use(http.get(`${base}/*`, answer), http.post(`${base}/*`, answer))
  return { calls: () => n }
}

describe('assertTimeout (#352)', () => {
  it('takes undefined and a finite non-negative number', () => {
    for (const ok of [undefined, 0, -0, 1, 1.5, 30_000, 2 ** 31, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE]) {
      expect(() => assertTimeout(ok, 'timeout')).not.toThrow()
    }
  })

  for (const value of BAD) {
    it(`refuses ${typeof value === 'bigint' ? `${value}n` : (JSON.stringify(value) ?? String(value))} (${typeof value}), naming the argument`, () => {
      const e = caught(() => assertTimeout(value, 'opts.timeout'))
      expect(e.argument).toBe('opts.timeout')
      expect(e.received).toBe(value)
      expect(e.message).toMatch(/^opts\.timeout must be a finite non-negative number/)
    })
  }
})

describe('ODataV3Client and timeout (#352)', () => {
  it('the constructor refuses a ClientOptions.timeout that is not a finite non-negative number', () => {
    for (const timeout of BAD) {
      const e = caught(() => new ODataV3Client({ ...opts, timeout } as unknown as typeof opts))
      expect(e.argument).toBe('opts.timeout')
      expect(e.received).toBe(timeout)
    }
  })

  it('the constructor takes no timeout, 0 and a positive one', () => {
    expect(() => new ODataV3Client(opts)).not.toThrow()
    expect(() => new ODataV3Client({ ...opts, timeout: 0 })).not.toThrow()
    expect(() => new ODataV3Client({ ...opts, timeout: 30_000 })).not.toThrow()
  })

  const calls: [string, (c: ODataV3Client, o: RequestOptions) => Promise<unknown>][] = [
    ['query().get', (c, o) => c.query('Catalog_X').get(o)],
    ['query().count', (c, o) => c.query('Catalog_X').count(o)],
    ['query().raw', (c, o) => c.query('Catalog_X').raw(o)],
    ['entity().create', (c, o) => c.entity('Catalog_X').create({ Description: 'x' }, o)],
    ['entity(key).readStream', (c, o) => c.entity('Catalog_X', GUID).readStream('Файл', o)],
  ]

  for (const [name, call] of calls) {
    it(`${name}: a per-call timeout that is not a finite non-negative number fails before any request`, async () => {
      const s = counted()
      const client = new ODataV3Client({ ...opts, timeout: 30_000 })
      for (const timeout of BAD) {
        const err = await call(client, { timeout } as unknown as RequestOptions).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(InvalidArgumentError)
        expect((err as InvalidArgumentError).argument).toBe('timeout')
        expect((err as InvalidArgumentError).received).toBe(timeout)
      }
      expect(s.calls()).toBe(0)
    })
  }

  it('a per-call timeout left undefined keeps the client’s, not "no timeout"', async () => {
    server.use(
      http.get(`${base}/Catalog_X`, async () => {
        await new Promise((r) => setTimeout(r, 200))
        return HttpResponse.json({ value: [] })
      }),
    )
    const client = new ODataV3Client({ ...opts, timeout: 20 })
    // What untyped code builds from an options object of its own: `{ timeout: o.timeout }`.
    const err = await client
      .query('Catalog_X')
      .get({ timeout: undefined } as unknown as RequestOptions)
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect((err as TimeoutError).timeoutMs).toBe(20)
  })

  it('the constructor keeps the timeout it checked — a getter is read once', async () => {
    server.use(
      http.get(`${base}/Catalog_X`, async () => {
        await new Promise((r) => setTimeout(r, 200))
        return HttpResponse.json({ value: [] })
      }),
    )
    const reads = [20, Number.NaN]
    const given = {
      ...opts,
      get timeout() {
        return reads.shift()
      },
    }
    const client = new ODataV3Client(given as unknown as typeof opts)
    const err = await client
      .query('Catalog_X')
      .get()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect((err as TimeoutError).timeoutMs).toBe(20)
  })

  it('a per-call timeout of 0 still turns the client’s off', async () => {
    server.use(
      http.get(`${base}/Catalog_X`, async () => {
        await new Promise((r) => setTimeout(r, 50))
        return HttpResponse.json({ value: [] })
      }),
    )
    const client = new ODataV3Client({ ...opts, timeout: 10 })
    await expect(client.query('Catalog_X').get({ timeout: 0 })).resolves.toMatchObject({ value: [] })
  })

  it('a per-call retry left undefined keeps the client’s policy; false still turns it off', async () => {
    const policy: RetryPolicy = {
      ...DEFAULT_RETRY_POLICY,
      maxRetries: 2,
      initialDelayMs: 1,
      maxDelayMs: 1,
      jitter: 'none',
    }
    const s = counted(503)
    const client = new ODataV3Client({ ...opts, retry: policy })
    await expect(
      client.query('Catalog_X').get({ retry: undefined } as unknown as RequestOptions),
    ).rejects.toMatchObject({ status: 503 })
    expect(s.calls()).toBe(3)
    await expect(client.query('Catalog_X').get({ retry: false })).rejects.toMatchObject({ status: 503 })
    expect(s.calls()).toBe(4)
  })
})
