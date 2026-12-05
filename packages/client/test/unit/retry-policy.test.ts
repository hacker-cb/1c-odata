import {
  BasicAuth,
  DEFAULT_RETRY_POLICY,
  InvalidArgumentError,
  ODataV3Client,
  type RetryPolicy,
} from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { assertRetryPolicy } from '../../src/client/options.js'
import { requestWithRetry } from '../../src/http/retry.js'
import { createMswServer } from '../fixtures/msw-server.js'
import { TEST_INDEX } from '../fixtures/schema.js'

const server = createMswServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const base = 'http://1c.test/odata/standard.odata'
const auth = BasicAuth({ username: 'u', password: 'p' })
const valid: RetryPolicy = { ...DEFAULT_RETRY_POLICY, initialDelayMs: 1, maxDelayMs: 1, jitter: 'none' }

function caught(fn: () => unknown): InvalidArgumentError {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(InvalidArgumentError)
    return e as InvalidArgumentError
  }
  throw new Error('expected InvalidArgumentError')
}

/** A 503 on every attempt, counted. */
function always503(): { calls: () => number } {
  let n = 0
  server.use(
    http.get(`${base}/Catalog_X`, () => {
      n++
      return new HttpResponse('down', { status: 503 })
    }),
  )
  return { calls: () => n }
}

describe('assertRetryPolicy (#308)', () => {
  it('accepts undefined, false, DEFAULT_RETRY_POLICY and a spread of it', () => {
    expect(() => assertRetryPolicy(undefined, 'retry')).not.toThrow()
    expect(() => assertRetryPolicy(false, 'retry')).not.toThrow()
    expect(() => assertRetryPolicy(DEFAULT_RETRY_POLICY, 'retry')).not.toThrow()
    expect(() => assertRetryPolicy({ ...DEFAULT_RETRY_POLICY, maxRetries: 0, jitter: 'none' }, 'retry')).not.toThrow()
    expect(() =>
      assertRetryPolicy({ ...valid, retryableMethods: ['POST'], retryableStatuses: [] }, 'retry'),
    ).not.toThrow()
  })

  // Each case wrapped in its own array: a bare array case would be spread into arguments.
  it.each<[unknown]>([[true], [null], [3], ['yes'], [[DEFAULT_RETRY_POLICY]]])(
    'rejects %j that is no policy, pointing at DEFAULT_RETRY_POLICY',
    (v) => {
      const e = caught(() => assertRetryPolicy(v, 'retry'))
      expect(e.argument).toBe('retry')
      expect(e.received).toBe(v)
      expect(e.message).toContain('DEFAULT_RETRY_POLICY')
    },
  )

  it.each<[keyof RetryPolicy, unknown]>([
    ['maxRetries', Number.NaN],
    ['maxRetries', undefined],
    ['maxRetries', -1],
    ['maxRetries', 1.5],
    ['maxRetries', Number.POSITIVE_INFINITY],
    ['maxRetries', Number.MAX_SAFE_INTEGER + 1],
    ['maxRetries', '3'],
    ['initialDelayMs', Number.NaN],
    ['initialDelayMs', -5],
    ['initialDelayMs', undefined],
    ['maxDelayMs', Number.POSITIVE_INFINITY],
    ['maxDelayMs', '5000'],
    ['backoffMultiplier', Number.NaN],
    ['backoffMultiplier', -2],
    ['retryableStatuses', undefined],
    ['retryableStatuses', 503],
    ['retryableStatuses', ['503']],
    ['retryableStatuses', [503.5]],
    ['retryableStatuses', new Array(1)],
    ['retryableStatuses', Object.assign(new Array(3), { 0: 502, 2: 504 })],
    ['retryableMethods', undefined],
    ['retryableMethods', 'GET'],
    ['retryableMethods', ['get']],
    ['retryableMethods', ['HEAD']],
    ['retryableMethods', ['toString']],
    ['retryableMethods', new Array(1)],
    ['jitter', undefined],
    ['jitter', 'random'],
  ])('rejects %s = %j, naming the field', (field, v) => {
    const e = caught(() => assertRetryPolicy({ ...valid, [field]: v }, 'opts.retry'))
    expect(e.argument).toBe(`opts.retry.${field}`)
    expect(e.received).toEqual(v)
    expect(e.message).toContain(`opts.retry.${field} must be`)
  })
})

describe('requestWithRetry checks its policy before the first attempt (#308)', () => {
  const config = { method: 'GET' as const, url: `${base}/Catalog_X`, headers: { Authorization: auth.header } }

  it('maxRetries: NaN is an InvalidArgumentError, not endless retries — no request made', async () => {
    const s = always503()
    await expect(requestWithRetry(config, { retry: { ...valid, maxRetries: Number.NaN } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'retry.maxRetries',
    })
    expect(s.calls()).toBe(0)
  })

  it('retry: true is an InvalidArgumentError, not a TypeError at the first failure', async () => {
    const s = always503()
    await expect(requestWithRetry(config, { retry: true as unknown as RetryPolicy })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'retry',
    })
    expect(s.calls()).toBe(0)
  })

  it('a policy changed while the call runs does not unbound it', async () => {
    // Arrays of its own: the default's are frozen.
    const shared: RetryPolicy = { ...valid, maxRetries: 1, retryableStatuses: [503], retryableMethods: ['GET'] }
    let n = 0
    server.use(
      http.get(`${base}/Catalog_X`, () => {
        n++
        shared.maxRetries = Number.NaN
        shared.retryableStatuses.push(500)
        return new HttpResponse('down', { status: 503 })
      }),
    )
    await expect(requestWithRetry(config, { retry: shared })).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(2)
  })

  it('a field read through a getter is read once, before the check', async () => {
    let reads = 0
    const tricky = {
      ...valid,
      get maxRetries() {
        reads++
        return reads === 1 ? 1 : Number.NaN
      },
    } as RetryPolicy
    const s = always503()
    await expect(requestWithRetry(config, { retry: tricky })).rejects.toMatchObject({ status: 503 })
    expect(s.calls()).toBe(2)
    expect(reads).toBe(1)
  })

  it('a policy whose fields come from its prototype is read whole', async () => {
    const { maxRetries: _own, ...rest } = valid
    const fromProto = Object.assign(Object.create({ maxRetries: 1 }), rest)
    const s = always503()
    await expect(requestWithRetry(config, { retry: fromProto as unknown as RetryPolicy })).rejects.toMatchObject({
      status: 503,
    })
    expect(s.calls()).toBe(2)
  })

  it('a hole is refused even where Array.prototype fills that index', async () => {
    const proto = Array.prototype as unknown as Record<number, unknown>
    proto[0] = 503
    try {
      const holey = { ...valid, retryableStatuses: new Array(1) as number[] }
      expect(() => assertRetryPolicy(holey, 'retry')).toThrow(InvalidArgumentError)
      const s = always503()
      await expect(requestWithRetry(config, { retry: holey })).rejects.toMatchObject({
        name: 'InvalidArgumentError',
        argument: 'retry.retryableStatuses',
      })
      expect(s.calls()).toBe(0)
    } finally {
      delete proto[0]
    }
  })

  it('a valid policy still stops after maxRetries', async () => {
    const s = always503()
    await expect(requestWithRetry(config, { retry: { ...valid, maxRetries: 2 } })).rejects.toMatchObject({
      status: 503,
    })
    expect(s.calls()).toBe(3)
  })
})

describe('ODataV3Client and retry (#308)', () => {
  const opts = { metadataIndex: TEST_INDEX, baseUrl: base, auth, serverTimezone: 'Europe/Moscow' }

  it('the constructor rejects an invalid ClientOptions.retry, naming the field', () => {
    const e = caught(() => new ODataV3Client({ ...opts, retry: { ...valid, maxRetries: Number.NaN } }))
    expect(e.argument).toBe('opts.retry.maxRetries')
    const t = caught(() => new ODataV3Client({ ...opts, retry: true as unknown as RetryPolicy }))
    expect(t.argument).toBe('opts.retry')
  })

  it('the constructor accepts a valid policy and no policy', () => {
    expect(() => new ODataV3Client({ ...opts, retry: DEFAULT_RETRY_POLICY })).not.toThrow()
    expect(() => new ODataV3Client(opts)).not.toThrow()
  })

  it('an invalid per-call RequestOptions.retry fails the call before any request', async () => {
    const s = always503()
    const client = new ODataV3Client(opts)
    await expect(
      client.query('Catalog_X').get({ retry: { ...valid, backoffMultiplier: Number.NaN } }),
    ).rejects.toMatchObject({ name: 'InvalidArgumentError', argument: 'retry.backoffMultiplier' })
    expect(s.calls()).toBe(0)
  })

  it('per-call retry: false still turns a client policy off', async () => {
    const s = always503()
    const client = new ODataV3Client({ ...opts, retry: valid })
    await expect(client.query('Catalog_X').get({ retry: false })).rejects.toMatchObject({ status: 503 })
    expect(s.calls()).toBe(1)
  })
})
