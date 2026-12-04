import {
  BasicAuth,
  HTTPError,
  InvalidArgumentError,
  NetworkError,
  type RequestEvent,
  TimeoutError,
} from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MAX_TIMER_MS } from '../../src/http/timer.js'
import { type AttemptTrace, request, requestStream } from '../../src/http/transport.js'
import { createMswServer } from '../fixtures/msw-server.js'

const server = createMswServer()

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const base = 'http://1c.test/odata/standard.odata'
const auth = BasicAuth({ username: 'u', password: 'p' })

describe('transport.request', () => {
  it('attaches Authorization + Accept + DataServiceVersion headers', async () => {
    let captured: Record<string, string> = {}
    server.use(
      http.get(`${base}/Catalog_X`, ({ request }) => {
        captured = Object.fromEntries(request.headers.entries())
        return HttpResponse.json({ value: [] })
      }),
    )

    const res = await request(
      {
        method: 'GET',
        url: `${base}/Catalog_X`,
        headers: {
          Authorization: auth.header,
          Accept: 'application/json;odata=nometadata',
          DataServiceVersion: '3.0',
          MaxDataServiceVersion: '3.0',
        },
      },
      {},
    )

    expect(res.status).toBe(200)
    expect(captured.authorization).toBe(auth.header)
    expect(captured['dataserviceversion']).toBe('3.0')
  })

  it('throws TimeoutError (carrying request context) when timeout fires', async () => {
    server.use(
      http.get(`${base}/Slow`, async () => {
        await new Promise((r) => setTimeout(r, 200))
        return HttpResponse.json({ value: [] })
      }),
    )

    const err = await request(
      { method: 'GET', url: `${base}/Slow`, headers: { Authorization: auth.header } },
      { timeout: 50 },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect((err as TimeoutError).request).toEqual({ method: 'GET', url: `${base}/Slow` })
  })

  it('thrown HTTPError carries request context (method + url)', async () => {
    server.use(
      http.get(`${base}/Missing`, () =>
        HttpResponse.json(
          { 'odata.error': { code: '9', message: { lang: 'ru', value: 'не найдено' } } },
          { status: 404 },
        ),
      ),
    )

    const err = await request(
      { method: 'GET', url: `${base}/Missing`, headers: { Authorization: auth.header } },
      {},
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HTTPError)
    expect((err as HTTPError).status).toBe(404)
    expect((err as HTTPError).request).toEqual({ method: 'GET', url: `${base}/Missing` })
  })

  it('respects per-call AbortSignal', async () => {
    const ctrl = new AbortController()
    server.use(
      http.get(`${base}/Slow`, async () => {
        await new Promise((r) => setTimeout(r, 200))
        return HttpResponse.json({ value: [] })
      }),
    )

    setTimeout(() => ctrl.abort(), 30)
    await expect(
      request({ method: 'GET', url: `${base}/Slow`, headers: { Authorization: auth.header }, signal: ctrl.signal }, {}),
    ).rejects.toThrowError(/aborted/i)
  })

  it('invokes beforeRequest/afterResponse hooks', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))

    const beforeRequest = vi.fn((req: RequestEvent) => req)
    const afterResponse = vi.fn()

    await request(
      { method: 'GET', url: `${base}/X`, headers: { Authorization: auth.header } },
      { hooks: { beforeRequest, afterResponse } },
    )

    expect(beforeRequest).toHaveBeenCalledOnce()
    expect(afterResponse).toHaveBeenCalledOnce()
  })

  it('beforeRequest may modify headers', async () => {
    let captured: Record<string, string> = {}
    server.use(
      http.get(`${base}/X`, ({ request }) => {
        captured = Object.fromEntries(request.headers.entries())
        return HttpResponse.json({ value: [] })
      }),
    )

    await request(
      { method: 'GET', url: `${base}/X`, headers: { Authorization: auth.header } },
      {
        hooks: {
          beforeRequest: (req) => ({ ...req, headers: { ...req.headers, 'x-correlation-id': 'abc-123' } }),
        },
      },
    )

    expect(captured['x-correlation-id']).toBe('abc-123')
  })
})

describe('transport.request — NetworkError carries the undici cause (#180)', () => {
  /** An undici-shaped rejection: `TypeError('fetch failed')` with the real reason in `cause`. */
  function fetchFailed(cause?: unknown): TypeError {
    return new TypeError('fetch failed', cause === undefined ? undefined : { cause })
  }
  function withCode(message: string, code: string): Error {
    return Object.assign(new Error(message), { code })
  }

  async function networkErrorFor(rejection: unknown): Promise<NetworkError> {
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(rejection)
    try {
      const err = await request({ method: 'GET', url: `${base}/X`, headers: {} }, {}).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(NetworkError)
      return err as NetworkError
    } finally {
      spy.mockRestore()
    }
  }

  it('appends the TLS code + text and a trust hint for a certificate-chain failure', async () => {
    const cause = withCode('unable to get local issuer certificate', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY')
    const err = await networkErrorFor(fetchFailed(cause))
    expect(err.message).toBe(
      'Network error: fetch failed (UNABLE_TO_GET_ISSUER_CERT_LOCALLY: unable to get local issuer certificate); ' +
        'the server certificate is not trusted by Node — add the issuing CA with NODE_EXTRA_CA_CERTS=/path/to/ca.pem, ' +
        'or trust the OS certificate store with NODE_USE_SYSTEM_CA=1 (README "Network configuration")',
    )
    // The original error stays reachable for programmatic inspection.
    expect((err.cause as TypeError).cause).toBe(cause)
  })

  it('appends a DNS failure without a TLS hint', async () => {
    const err = await networkErrorFor(fetchFailed(withCode('getaddrinfo ENOTFOUND 1c.example', 'ENOTFOUND')))
    expect(err.message).toBe('Network error: fetch failed (getaddrinfo ENOTFOUND 1c.example)')
  })

  it('reads the per-address errors of an AggregateError whose own message is empty', async () => {
    const agg = Object.assign(
      new AggregateError(
        [
          withCode('connect ECONNREFUSED ::1:8080', 'ECONNREFUSED'),
          withCode('connect ECONNREFUSED 127.0.0.1:8080', 'ECONNREFUSED'),
        ],
        '',
      ),
      { code: 'ECONNREFUSED' },
    )
    const err = await networkErrorFor(fetchFailed(agg))
    expect(err.message).toBe(
      'Network error: fetch failed (connect ECONNREFUSED ::1:8080; connect ECONNREFUSED 127.0.0.1:8080)',
    )
  })

  it('falls back to the cause text when it has no code', async () => {
    const err = await networkErrorFor(fetchFailed(new Error('bad port')))
    expect(err.message).toBe('Network error: fetch failed (bad port)')
  })

  it('follows a nested cause — a proxy TLS failure names the certificate error under it', async () => {
    const tls = withCode('unable to get local issuer certificate', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY')
    const proxy = Object.assign(new Error('Secure Proxy Connection failed', { cause: tls }), {
      code: 'UND_ERR_PRX_TLS',
    })
    const err = await networkErrorFor(fetchFailed(proxy))
    expect(err.message).toMatch(
      /^Network error: fetch failed \(UND_ERR_PRX_TLS: Secure Proxy Connection failed; UNABLE_TO_GET_ISSUER_CERT_LOCALLY: unable to get local issuer certificate\); the server certificate is not trusted by Node/,
    )
  })

  it('keeps the trust hint when the outer message already repeats the cause', async () => {
    const cause = withCode('self-signed certificate', 'DEPTH_ZERO_SELF_SIGNED_CERT')
    const err = await networkErrorFor(new Error('DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate', { cause }))
    expect(err.message).toMatch(/^Network error: DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate; the server/)
  })

  it('reads an AggregateError thrown directly, with no cause', async () => {
    const agg = new AggregateError([withCode('connect ETIMEDOUT 10.0.0.1:80', 'ETIMEDOUT')], '')
    expect((await networkErrorFor(agg)).message).toBe('Network error: unknown (connect ETIMEDOUT 10.0.0.1:80)')
  })

  it('keeps a code that the sub-error message does not name', async () => {
    const agg = new AggregateError(
      [withCode('connect failed', 'ECONNREFUSED'), withCode('connect failed', 'ETIMEDOUT')],
      '',
    )
    expect((await networkErrorFor(fetchFailed(agg))).message).toBe(
      'Network error: fetch failed (ECONNREFUSED: connect failed; ETIMEDOUT: connect failed)',
    )
  })

  it('follows the cause of each AggregateError attempt', async () => {
    const tls = withCode('self-signed certificate in certificate chain', 'SELF_SIGNED_CERT_IN_CHAIN')
    const attempt = Object.assign(new Error('Secure Proxy Connection failed', { cause: tls }), {
      code: 'UND_ERR_PRX_TLS',
    })
    const err = await networkErrorFor(fetchFailed(new AggregateError([attempt], '')))
    expect(err.message).toMatch(/SELF_SIGNED_CERT_IN_CHAIN: self-signed certificate in certificate chain\); the server/)
  })

  it('shows the code of an AggregateError thrown directly when nothing else names it', async () => {
    const agg = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' })
    expect((await networkErrorFor(agg)).message).toBe('Network error: unknown (ECONNREFUSED)')
  })

  it('does not repeat the code of the caught error when its message names it', async () => {
    const err = await networkErrorFor(withCode('read ECONNRESET', 'ECONNRESET'))
    expect(err.message).toBe('Network error: read ECONNRESET')
  })

  it('keeps attempts whose texts are prefixes of each other', async () => {
    const agg = new AggregateError(
      [
        withCode('connect ECONNREFUSED 10.0.0.1:80', 'ECONNREFUSED'),
        withCode('connect ECONNREFUSED 10.0.0.1:8080', 'ECONNREFUSED'),
      ],
      '',
    )
    expect((await networkErrorFor(fetchFailed(agg))).message).toBe(
      'Network error: fetch failed (connect ECONNREFUSED 10.0.0.1:80; connect ECONNREFUSED 10.0.0.1:8080)',
    )
  })

  it('still yields a NetworkError when inspecting the cause throws', async () => {
    const hostile = new Error('fetch failed')
    Object.defineProperty(hostile, 'cause', {
      get() {
        throw new Error('boom')
      },
    })
    const err = await networkErrorFor(hostile)
    expect(err.message).toBe('Network error: fetch failed')
    expect(err.cause).toBe(hostile)
  })

  it('keeps the bare message when there is no cause, or it adds nothing', async () => {
    expect((await networkErrorFor(fetchFailed())).message).toBe('Network error: fetch failed')
    expect((await networkErrorFor(new Error('socket hang up', { cause: new Error('socket hang up') }))).message).toBe(
      'Network error: socket hang up',
    )
    expect((await networkErrorFor(fetchFailed({ unrelated: true }))).message).toBe('Network error: fetch failed')
    // A short cause text that merely occurs inside the outer message is still shown.
    expect((await networkErrorFor(fetchFailed(new Error('failed')))).message).toBe(
      'Network error: fetch failed (failed)',
    )
  })
})

describe('transport — timeout around beforeRequest (#190)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const target = { method: 'GET' as const, url: `${base}/X`, headers: { Authorization: auth.header } }

  for (const [name, call] of [
    ['request', request],
    ['requestStream', requestStream],
  ] as const) {
    it(`${name}: a rejecting hook fails the call with its own error, leaving no timer and its signal aborted`, async () => {
      vi.useFakeTimers()
      const hookErr = new Error('token fetch failed')
      let hookSignal: AbortSignal | undefined
      const onError = vi.fn()
      const err = await call(target, {
        timeout: 60_000,
        hooks: {
          beforeRequest: async (req) => {
            hookSignal = req.signal
            throw hookErr
          },
          onError,
        },
      }).catch((e: unknown) => e)
      expect(err).toBe(hookErr)
      expect(onError).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      // The call is over: work the hook left running under its signal is cancelled.
      expect(hookSignal?.aborted).toBe(true)
    })

    it(`${name}: a hook still pending at the deadline fails the call with TimeoutError, even ignoring the signal`, async () => {
      const onError = vi.fn()
      const err = await call(target, {
        timeout: 30,
        hooks: { beforeRequest: () => new Promise<void>(() => {}), onError },
      }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(TimeoutError)
      expect((err as TimeoutError).timeoutMs).toBe(30)
      expect(onError).toHaveBeenCalledOnce()
      expect(onError.mock.calls[0]?.[1]).toBe(err)
    })

    it(`${name}: a hook aborted by the deadline through its signal yields TimeoutError, not a bare AbortError`, async () => {
      const err = await call(target, {
        timeout: 30,
        hooks: {
          beforeRequest: (req) =>
            new Promise<void>((_, reject) => {
              req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true })
            }),
        },
      }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(TimeoutError)
    })

    it(`${name}: a caller's abort during the hook stays the caller's abort, not a timeout`, async () => {
      const ctrl = new AbortController()
      const onError = vi.fn()
      setTimeout(() => ctrl.abort(), 10)
      const err = await call(target, {
        timeout: 5_000,
        signal: ctrl.signal,
        hooks: { beforeRequest: () => new Promise<void>(() => {}), onError },
      }).catch((e: unknown) => e)
      expect(err).not.toBeInstanceOf(TimeoutError)
      expect((err as Error).name).toBe('AbortError')
      expect(onError).not.toHaveBeenCalled()
    })
  }

  it('calls beforeRequest as a method of the hooks object, synchronously', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))
    let ran = false
    const hooks = {
      token: 'abc',
      beforeRequest(this: { token: string }, req: RequestEvent): RequestEvent {
        ran = true
        return { ...req, headers: { ...req.headers, 'x-token': this.token } }
      },
    }
    const pending = request(target, { timeout: 60_000, hooks })
    expect(ran).toBe(true)
    await expect(pending).resolves.toMatchObject({ status: 200 })
  })
})

describe('requestStream — a throwing afterResponse releases the response (#189)', () => {
  it('cancels the unread body and rethrows the hook’s error as is', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({ cancel })
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }))
    try {
      const hookErr = new Error('metrics down')
      const err = await requestStream(
        { method: 'GET', url: `${base}/File`, headers: {} },
        {
          hooks: {
            afterResponse: () => {
              throw hookErr
            },
          },
        },
      ).catch((e: unknown) => e)
      expect(err).toBe(hookErr)
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('transport — a caller’s abort beats a later timeout (#189)', () => {
  it('a caller abort before the timer fires stays the caller’s abort', async () => {
    server.use(
      http.get(`${base}/Slow`, async () => {
        await new Promise((r) => setTimeout(r, 300))
        return HttpResponse.json({ value: [] })
      }),
    )
    const ctrl = new AbortController()
    const reason = new Error('caller gave up')
    const onError = vi.fn()
    // The caller aborts at 20 ms; the timer would fire at 40 ms — both before fetch settles here.
    setTimeout(() => ctrl.abort(reason), 20)
    const err = await request(
      { method: 'GET', url: `${base}/Slow`, headers: {}, signal: ctrl.signal },
      {
        timeout: 40,
        hooks: {
          beforeRequest: () => new Promise<void>((r) => setTimeout(r, 60)),
          onError,
        },
      },
    ).catch((e: unknown) => e)
    expect(err).toBe(reason)
    expect(err).not.toBeInstanceOf(TimeoutError)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('transport — the per-call hook trace retry reads (#189)', () => {
  const at = (path: string) => ({ method: 'GET' as const, url: `${base}/${path}`, headers: {} })
  const failing = () =>
    new HttpResponse('{"odata.error":{"code":"0","message":{"value":"busy"}}}', {
      status: 503,
      headers: { 'content-type': 'application/json' },
    })

  it('records a hook’s own exception, not onError rethrowing what it was handed', async () => {
    server.use(
      http.get(`${base}/Ok`, () => HttpResponse.json({ value: [] })),
      http.get(`${base}/Busy`, failing),
    )
    const afterTrace: AttemptTrace = { threw: false }
    await request(at('Ok'), { hooks: { afterResponse: () => Promise.reject(new Error('x')) } }, afterTrace).catch(
      () => {},
    )
    expect(afterTrace.threw).toBe(true)

    const rethrowTrace: AttemptTrace = { threw: false }
    const rethrown = await request(
      at('Busy'),
      {
        hooks: {
          onError: (_req, e) => {
            throw e
          },
        },
      },
      rethrowTrace,
    ).catch((e: unknown) => e)
    expect(rethrown).toBeInstanceOf(HTTPError)
    expect(rethrowTrace.threw).toBe(false)

    const otherTrace: AttemptTrace = { threw: false }
    await request(
      at('Busy'),
      {
        hooks: {
          onError: () => {
            throw new Error('re-login')
          },
        },
      },
      otherTrace,
    ).catch(() => {})
    expect(otherTrace.threw).toBe(true)
  })

  it('keeps two concurrent calls apart when their hooks throw the same error object', async () => {
    server.use(
      http.get(`${base}/Ok`, () => HttpResponse.json({ value: [] })),
      http.get(`${base}/Busy`, failing),
    )
    let release = (): void => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    let handed: unknown
    let held = (): void => {}
    const holding = new Promise<void>((r) => {
      held = r
    })
    // B: onError holds the error it was handed, then rethrows it — the library's error.
    const bTrace: AttemptTrace = { threw: false }
    const b = request(
      at('Busy'),
      {
        hooks: {
          onError: async (_req, e) => {
            handed = e
            held()
            await gate
            throw e
          },
        },
      },
      bTrace,
    ).catch((e: unknown) => e)
    await holding
    // A: its afterResponse throws that same object — A's hook's own exception.
    const aTrace: AttemptTrace = { threw: false }
    const a = request(
      at('Ok'),
      {
        hooks: {
          afterResponse: async () => {
            release()
            await b
            throw handed
          },
        },
      },
      aTrace,
    ).catch((e: unknown) => e)
    expect(await a).toBe(handed)
    expect(await b).toBe(handed)
    expect(aTrace.threw).toBe(true)
    expect(bTrace.threw).toBe(false)
  })
})

describe('transport — beforeRequest under a request signal, merged (#189 over #190)', () => {
  it('a caller abort during the hook leaves no timer behind', async () => {
    vi.useFakeTimers()
    try {
      const ctrl = new AbortController()
      const reason = new Error('caller gave up')
      const pending = request(
        { method: 'GET', url: `${base}/X`, headers: {}, signal: ctrl.signal },
        { timeout: 60_000, hooks: { beforeRequest: () => new Promise<void>(() => {}) } },
      ).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(10)
      ctrl.abort(reason)
      expect(await pending).toBe(reason)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a hook that failed first keeps its own error even if the caller aborts right after', async () => {
    const ctrl = new AbortController()
    const hookErr = new Error('token refresh failed')
    const err = await request(
      { method: 'GET', url: `${base}/X`, headers: {}, signal: ctrl.signal },
      {
        timeout: 60_000,
        hooks: {
          beforeRequest: () => {
            queueMicrotask(() => ctrl.abort(new Error('late abort')))
            throw hookErr
          },
        },
      },
    ).catch((e: unknown) => e)
    expect(err).toBe(hookErr)
  })
})

describe('requestStream — timeout around afterResponse (#204)', () => {
  const target = { method: 'GET' as const, url: `${base}/X`, headers: { Authorization: auth.header } }

  /** A 200 whose unread body records its cancellation. */
  function streamed() {
    const cancel = vi.fn()
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(new ReadableStream({ cancel }), { status: 200 }))
    return { cancel, restore: () => spy.mockRestore() }
  }

  it('a hook still pending at the deadline fails the call with TimeoutError, even ignoring the signal; the body is cancelled', async () => {
    const { cancel, restore } = streamed()
    try {
      const afterResponse = vi.fn(() => new Promise<void>(() => {}))
      const onError = vi.fn()
      const err = await requestStream(target, { timeout: 30, hooks: { afterResponse, onError } }).catch(
        (e: unknown) => e,
      )
      expect(afterResponse).toHaveBeenCalledOnce()
      expect(err).toBeInstanceOf(TimeoutError)
      expect((err as TimeoutError).timeoutMs).toBe(30)
      expect(onError).toHaveBeenCalledOnce()
      expect(onError.mock.calls[0]?.[1]).toBe(err)
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      restore()
    }
  })

  it('a hook aborted by the deadline through its signal yields TimeoutError, not a bare AbortError', async () => {
    const { restore } = streamed()
    try {
      const afterResponse = vi.fn(
        (req: RequestEvent) =>
          new Promise<void>((_, reject) => {
            req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true })
          }),
      )
      const err = await requestStream(target, { timeout: 30, hooks: { afterResponse } }).catch((e: unknown) => e)
      expect(afterResponse).toHaveBeenCalledOnce()
      expect(err).toBeInstanceOf(TimeoutError)
    } finally {
      restore()
    }
  })

  it('a hook stopping the abort event on req.signal still cannot hold the call past the deadline', async () => {
    const { restore } = streamed()
    try {
      const afterResponse = (req: RequestEvent) => {
        req.signal?.addEventListener('abort', (ev) => ev.stopImmediatePropagation())
        return new Promise<void>(() => {})
      }
      const err = await requestStream(target, { timeout: 30, hooks: { afterResponse } }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(TimeoutError)
    } finally {
      restore()
    }
  })

  it("a caller's abort during the hook stays the caller's abort, not a timeout", async () => {
    const { cancel, restore } = streamed()
    try {
      const ctrl = new AbortController()
      const reason = new Error('caller gave up')
      const onError = vi.fn()
      const afterResponse = () => {
        setTimeout(() => ctrl.abort(reason), 10)
        return new Promise<void>(() => {})
      }
      const err = await requestStream(target, {
        timeout: 5_000,
        signal: ctrl.signal,
        hooks: { afterResponse, onError },
      }).catch((e: unknown) => e)
      expect(err).toBe(reason)
      expect(onError).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      restore()
    }
  })

  it('a hook that throws its own error ends the call with it, and aborts what it left under req.signal', async () => {
    const { restore } = streamed()
    try {
      const hookErr = new Error('metrics down')
      let hookSignal: AbortSignal | undefined
      const err = await requestStream(target, {
        timeout: 60_000,
        hooks: {
          afterResponse: (req) => {
            hookSignal = req.signal
            throw hookErr
          },
        },
      }).catch((e: unknown) => e)
      expect(err).toBe(hookErr)
      expect(hookSignal?.aborted).toBe(true)
    } finally {
      restore()
    }
  })

  it('a throwing hooks getter still releases the body', async () => {
    const { cancel, restore } = streamed()
    try {
      const getterErr = new Error('hooks getter')
      let reads = 0
      const opts = {
        timeout: 60_000,
        get hooks() {
          reads++
          if (reads > 1) throw getterErr
          return {}
        },
      }
      const err = await requestStream(target, opts).catch((e: unknown) => e)
      expect(err).toBe(getterErr)
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      restore()
    }
  })

  it('a hook that settles in time leaves the call as it was', async () => {
    const { restore } = streamed()
    try {
      const res = await requestStream(target, {
        timeout: 5_000,
        hooks: { afterResponse: () => new Promise<void>((r) => setTimeout(r, 10)) },
      })
      expect(res.response.status).toBe(200)
      await res.response.body?.cancel()
    } finally {
      restore()
    }
  })
})

describe('request — afterResponse is not bounded by the timeout (#204)', () => {
  it('a hook slower than the timeout leaves the response read before it standing', async () => {
    server.use(http.post(`${base}/Document_X`, () => HttpResponse.json({ Ref_Key: 'k' }, { status: 201 })))
    const onError = vi.fn()
    const res = await request(
      { method: 'POST', url: `${base}/Document_X`, headers: { Authorization: auth.header }, body: '{}' },
      { timeout: 300, hooks: { afterResponse: () => new Promise<void>((r) => setTimeout(r, 600)), onError } },
    )
    expect(res.status).toBe(201)
    expect(res.body).toContain('"Ref_Key"')
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('transport — a hook error aborts req.signal without a timeout (#217)', () => {
  const target = { method: 'GET' as const, url: `${base}/X`, headers: { Authorization: auth.header } }

  function ok(status = 200) {
    server.use(
      http.get(`${base}/X`, () =>
        status < 400 ? HttpResponse.json({ value: [] }) : new HttpResponse('upstream down', { status }),
      ),
    )
  }

  for (const [name, call] of [
    ['request', request],
    ['requestStream', requestStream],
  ] as const) {
    it(`${name}: req.signal is set with no timeout and no signal, and a normal call leaves it unaborted`, async () => {
      ok()
      let hookSignal: AbortSignal | undefined
      const res = await call(target, {
        hooks: {
          beforeRequest: (req) => {
            hookSignal = req.signal
          },
        },
      })
      if ('response' in res) void res.response.body?.cancel().catch(() => {})
      expect(hookSignal).toBeInstanceOf(AbortSignal)
      expect(hookSignal?.aborted).toBe(false)
    })

    it(`${name}: beforeRequest throwing aborts req.signal with no timeout`, async () => {
      const hookErr = new Error('token fetch failed')
      let hookSignal: AbortSignal | undefined
      const err = await call(target, {
        hooks: {
          beforeRequest: (req) => {
            hookSignal = req.signal
            throw hookErr
          },
        },
      }).catch((e: unknown) => e)
      expect(err).toBe(hookErr)
      expect(hookSignal?.aborted).toBe(true)
    })

    it(`${name}: afterResponse throwing aborts req.signal with no timeout`, async () => {
      ok()
      const hookErr = new Error('metrics down')
      let hookSignal: AbortSignal | undefined
      const err = await call(target, {
        hooks: {
          afterResponse: (req) => {
            hookSignal = req.signal
            throw hookErr
          },
        },
      }).catch((e: unknown) => e)
      expect(err).toBe(hookErr)
      expect(hookSignal?.aborted).toBe(true)
    })

    it(`${name}: onError throwing its own error on an HTTP error aborts req.signal; rethrowing the one it was handed does not`, async () => {
      ok(500)
      const own = new Error('re-login failed')
      let ownSignal: AbortSignal | undefined
      const err = await call(target, {
        hooks: {
          onError: (req) => {
            ownSignal = req.signal
            throw own
          },
        },
      }).catch((e: unknown) => e)
      expect(err).toBe(own)
      expect(ownSignal?.aborted).toBe(true)

      let handedSignal: AbortSignal | undefined
      const handed = await call(target, {
        hooks: {
          onError: (req, e) => {
            handedSignal = req.signal
            throw e
          },
        },
      }).catch((e: unknown) => e)
      expect(handed).toBeInstanceOf(HTTPError)
      expect(handedSignal?.aborted).toBe(false)
    })

    it(`${name}: onError throwing its own error on a network failure aborts req.signal`, async () => {
      server.use(http.get(`${base}/X`, () => HttpResponse.error()))
      const own = new Error('alerting down')
      let hookSignal: AbortSignal | undefined
      const err = await call(target, {
        hooks: {
          onError: (req) => {
            hookSignal = req.signal
            throw own
          },
        },
      }).catch((e: unknown) => e)
      expect(err).toBe(own)
      expect(hookSignal?.aborted).toBe(true)
    })
  }

  it('the abort reason is the hook’s own error', async () => {
    const hookErr = new Error('token fetch failed')
    let hookSignal: AbortSignal | undefined
    await request(target, {
      hooks: {
        beforeRequest: (req) => {
          hookSignal = req.signal
          throw hookErr
        },
      },
    }).catch(() => {})
    expect(hookSignal?.reason).toBe(hookErr)
  })

  it('a replacement event from beforeRequest keeps the call’s signal for the hooks after it', async () => {
    ok()
    let before: AbortSignal | undefined
    let after: AbortSignal | undefined
    await request(target, {
      hooks: {
        beforeRequest: (req) => {
          before = req.signal
          return { method: req.method, url: req.url, headers: { ...req.headers, 'X-Trace': '1' } }
        },
        afterResponse: (req) => {
          after = req.signal
        },
      },
    })
    expect(after).toBeInstanceOf(AbortSignal)
    expect(after).toBe(before)
  })

  it('request: a hooks getter throwing after the response is the hook’s own error — recorded, signal aborted', async () => {
    ok()
    const getterErr = new Error('hooks getter')
    let reads = 0
    let hookSignal: AbortSignal | undefined
    const trace: AttemptTrace = { threw: false }
    const err = await request(
      target,
      {
        get hooks() {
          reads++
          if (reads > 1) throw getterErr
          return {
            beforeRequest: (req: RequestEvent) => {
              hookSignal = req.signal
            },
          }
        },
      },
      trace,
    ).catch((e: unknown) => e)
    expect(err).toBe(getterErr)
    expect(trace.threw).toBe(true)
    expect(hookSignal?.aborted).toBe(true)
  })

  it('request: the timeout stops once the body is read — it never aborts req.signal under a slow afterResponse', async () => {
    // fetch answers at once, so the deadline is past only while the hook runs.
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{"value":[]}', { status: 200 }))
    try {
      let hookSignal: AbortSignal | undefined
      const res = await request(target, {
        timeout: 20,
        hooks: {
          afterResponse: async (req) => {
            hookSignal = req.signal
            await new Promise((r) => setTimeout(r, 60))
            if (req.signal?.aborted) throw req.signal.reason
          },
        },
      })
      expect(res.status).toBe(200)
      expect(hookSignal?.aborted).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('requestStream: the timeout stops once an error body is read — it never aborts req.signal under onError', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('down', { status: 503 }))
    try {
      let hookSignal: AbortSignal | undefined
      const err = await requestStream(target, {
        timeout: 20,
        hooks: {
          onError: async (req) => {
            hookSignal = req.signal
            await new Promise((r) => setTimeout(r, 60))
          },
        },
      }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(HTTPError)
      expect(hookSignal?.aborted).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('a beforeRequest dropping req.signal from its event leaves it for the hooks after it; a returned event keeps its identity', async () => {
    ok()
    let returned: RequestEvent | undefined
    let after: RequestEvent | undefined
    await request(target, {
      hooks: {
        beforeRequest: (req) => {
          delete req.signal
          returned = { method: req.method, url: req.url, headers: req.headers }
          return returned
        },
        afterResponse: (req) => {
          after = req
        },
      },
    })
    expect(after).toBe(returned)
    expect(after?.signal).toBeInstanceOf(AbortSignal)

    let mutated: RequestEvent | undefined
    await request(target, {
      hooks: {
        beforeRequest: (req) => {
          delete req.signal
        },
        afterResponse: (req) => {
          mutated = req
        },
      },
    })
    expect(mutated?.signal).toBeInstanceOf(AbortSignal)
  })

  it('a caller signal aborted by a hook error is not the caller’s: their own signal stays unaborted', async () => {
    const caller = new AbortController()
    const err = await request(target, {
      signal: caller.signal,
      hooks: {
        beforeRequest: () => {
          throw new Error('boom')
        },
      },
    }).catch((e: unknown) => e)
    expect((err as Error).message).toBe('boom')
    expect(caller.signal.aborted).toBe(false)
  })
})

describe('transport — the wait for onError is bounded by the request signal (#212)', () => {
  const target = { method: 'GET' as const, url: `${base}/X`, headers: { Authorization: auth.header } }
  const never = () => new Promise<void>(() => {})

  /** fetch that fails on the wire at once. */
  function wireFails() {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      })
    })
  }

  /** fetch that never answers, honouring its signal. */
  function hangs() {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_, reject) => {
          const signal = init?.signal
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
    )
  }

  for (const [name, call] of [
    ['request', request],
    ['requestStream', requestStream],
  ] as const) {
    it(`${name}: on a timeout onError is called with the TimeoutError but not waited for`, async () => {
      const spy = hangs()
      try {
        const onError = vi.fn((_req: RequestEvent, _err: unknown) => never())
        const err = await call(target, { timeout: 20, hooks: { onError } }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(TimeoutError)
        expect(onError).toHaveBeenCalledOnce()
        expect(onError.mock.calls[0]?.[1]).toBe(err)
      } finally {
        spy.mockRestore()
      }
    })

    it(`${name}: on a timeout an onError rejecting later is handled, and the call stays a TimeoutError`, async () => {
      const spy = hangs()
      try {
        const late = new Error('log sink down')
        const err = await call(target, {
          timeout: 20,
          hooks: {
            onError: async () => {
              await new Promise((r) => setTimeout(r, 10))
              throw late
            },
          },
        }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(TimeoutError)
        // Let the hook reject: an unhandled rejection would fail the run.
        await new Promise((r) => setTimeout(r, 30))
      } finally {
        spy.mockRestore()
      }
    })

    it(`${name}: on a wire failure a hanging onError is cut by the deadline — the call keeps its NetworkError`, async () => {
      const spy = wireFails()
      try {
        let hookSignal: AbortSignal | undefined
        const onError = vi.fn((req: RequestEvent, _err: unknown) => {
          hookSignal = req.signal
          return never()
        })
        const err = await call(target, { timeout: 30, hooks: { onError } }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(NetworkError)
        expect(onError.mock.calls[0]?.[1]).toBe(err)
        // The outrun hook's work under req.signal is cancelled.
        expect(hookSignal?.aborted).toBe(true)
      } finally {
        spy.mockRestore()
      }
    })

    it(`${name}: on a wire failure a caller's abort during onError fails the call with the abort's reason`, async () => {
      const spy = wireFails()
      try {
        const ctrl = new AbortController()
        const reason = new Error('user navigated away')
        const err = await call(target, {
          signal: ctrl.signal,
          hooks: {
            onError: () => {
              setTimeout(() => ctrl.abort(reason), 10)
              return never()
            },
          },
        }).catch((e: unknown) => e)
        expect(err).toBe(reason)
      } finally {
        spy.mockRestore()
      }
    })

    it(`${name}: on a wire failure with no timeout and no signal onError is waited for, as before`, async () => {
      const spy = wireFails()
      try {
        let done = false
        const err = await call(target, {
          hooks: {
            onError: async () => {
              await new Promise((r) => setTimeout(r, 30))
              done = true
            },
          },
        }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(NetworkError)
        expect(done).toBe(true)
      } finally {
        spy.mockRestore()
      }
    })

    it(`${name}: on a wire failure an onError in time keeps its say — its own error, or the one it rethrows`, async () => {
      const spy = wireFails()
      try {
        const own = new Error('alerting down')
        let ownSignal: AbortSignal | undefined
        const err = await call(target, {
          timeout: 1000,
          hooks: {
            onError: (req) => {
              ownSignal = req.signal
              throw own
            },
          },
        }).catch((e: unknown) => e)
        expect(err).toBe(own)
        expect(ownSignal?.aborted).toBe(true)

        const rethrown = await call(target, {
          timeout: 1000,
          hooks: {
            onError: (_req, e) => {
              throw e
            },
          },
        }).catch((e: unknown) => e)
        expect(rethrown).toBeInstanceOf(NetworkError)
      } finally {
        spy.mockRestore()
      }
    })

    it(`${name}: a caller's abort during onError on an HTTP error fails the call with the abort's reason`, async () => {
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('down', { status: 503 }))
      try {
        const ctrl = new AbortController()
        const reason = new Error('user navigated away')
        let hookSignal: AbortSignal | undefined
        const err = await call(target, {
          signal: ctrl.signal,
          hooks: {
            onError: (req) => {
              hookSignal = req.signal
              setTimeout(() => ctrl.abort(reason), 10)
              return never()
            },
          },
        }).catch((e: unknown) => e)
        expect(err).toBe(reason)
        expect(hookSignal?.aborted).toBe(true)
      } finally {
        spy.mockRestore()
      }
    })

    it(`${name}: onError on an HTTP error is not bounded by the timeout — the exchange is over`, async () => {
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('down', { status: 503 }))
      try {
        let done = false
        const err = await call(target, {
          timeout: 20,
          hooks: {
            onError: async () => {
              await new Promise((r) => setTimeout(r, 60))
              done = true
            },
          },
        }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(HTTPError)
        expect(done).toBe(true)
      } finally {
        spy.mockRestore()
      }
    })
  }

  it('a timeout during a beforeRequest that dropped req.signal: onError still gets the signal', async () => {
    let seen: AbortSignal | undefined
    const err = await request(target, {
      timeout: 20,
      hooks: {
        beforeRequest: (req) => {
          delete req.signal
          return never()
        },
        onError: (req) => {
          seen = req.signal
        },
      },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect(seen?.aborted).toBe(true)
  })

  it('a caller’s abort during a buffered afterResponse leaves the HTTP error standing — with or without onError', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('stale', { status: 412 }))
    try {
      for (const onError of [
        undefined,
        vi.fn(() => never()),
        vi.fn(() => {
          throw new Error('own')
        }),
      ]) {
        const ctrl = new AbortController()
        const err = await request(target, {
          signal: ctrl.signal,
          hooks: {
            afterResponse: () => {
              ctrl.abort(new Error('user left'))
            },
            ...(onError ? { onError } : {}),
          },
        }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(HTTPError)
        expect((err as HTTPError).status).toBe(412)
        if (onError) expect(onError).toHaveBeenCalledOnce()
      }
    } finally {
      spy.mockRestore()
    }
  })

  it('an afterResponse dropping req.signal leaves it for onError', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('down', { status: 503 }))
    try {
      let seen: AbortSignal | undefined
      await request(target, {
        hooks: {
          afterResponse: (req) => {
            delete req.signal
          },
          onError: (req) => {
            seen = req.signal
          },
        },
      }).catch(() => {})
      expect(seen).toBeInstanceOf(AbortSignal)
    } finally {
      spy.mockRestore()
    }
  })

  it('a timeout during beforeRequest: onError is not waited for either', async () => {
    const onError = vi.fn(never)
    const err = await request(target, {
      timeout: 20,
      hooks: { beforeRequest: () => never(), onError },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect(onError).toHaveBeenCalledOnce()
  })
})

describe('transport — a timeout past what a timer keeps (#232)', () => {
  const target = { method: 'GET' as const, url: `${base}/Slowish`, headers: { Authorization: auth.header } }
  // Slower than the 1 ms an overflowing timer fires after.
  const slowish = () =>
    server.use(
      http.get(`${base}/Slowish`, async () => {
        await new Promise((r) => setTimeout(r, 50))
        return HttpResponse.json({ value: [] })
      }),
    )
  const calls = [
    ['request', async (timeout: number) => (await request(target, { timeout })).status],
    [
      'requestStream',
      async (timeout: number) => {
        const { response } = await requestStream(target, { timeout })
        await response.text()
        return response.status
      },
    ],
  ] as const

  afterEach(() => {
    vi.restoreAllMocks()
  })

  for (const [name, call] of calls) {
    for (const timeout of [MAX_TIMER_MS + 1, 3e9]) {
      it(`${name}: timeout ${timeout} is capped at 2³¹−1 ms rather than firing at once`, async () => {
        slowish()
        const spy = vi.spyOn(globalThis, 'setTimeout')
        expect(await call(timeout)).toBe(200)
        expect(spy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_MS)
      })
    }

    it(`${name}: timeout 0 disables the timeout`, async () => {
      slowish()
      // A timer started with it would fire after 1 ms, before the 50 ms response.
      expect(await call(0)).toBe(200)
    })
  }

  it('a throwing getter on the event beforeRequest returns ends the call and clears the capped timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const getterErr = new Error('token unavailable')
      let hookSignal: AbortSignal | undefined
      const trace: AttemptTrace = { threw: false }
      const err = await request(
        target,
        {
          timeout: 3e9,
          hooks: {
            beforeRequest: (req) => {
              hookSignal = req.signal
              return Object.defineProperty({ ...req }, 'headers', {
                get() {
                  throw getterErr
                },
              })
            },
          },
        },
        trace,
      ).catch((e: unknown) => e)
      expect(err).toBe(getterErr)
      expect(vi.getTimerCount()).toBe(0)
      expect(hookSignal?.aborted).toBe(true)
      expect(trace.threw).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a capped timeout that fires reports the capped value', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = request(target, {
        timeout: 3e9,
        hooks: { beforeRequest: () => new Promise<void>(() => {}) },
      }).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(MAX_TIMER_MS)
      const err = await pending
      expect(err).toBeInstanceOf(TimeoutError)
      expect((err as TimeoutError).timeoutMs).toBe(MAX_TIMER_MS)
      expect((err as TimeoutError).message).toBe(`Request timed out after ${MAX_TIMER_MS}ms`)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('transport — the request is read once, right after beforeRequest (#259)', () => {
  const target = { method: 'GET' as const, url: `${base}/X`, headers: { Authorization: auth.header } }

  /** `req` with a `url` getter returning it once and throwing on every read after. */
  function urlReadOnce(req: RequestEvent, err: Error): RequestEvent & { reads: number } {
    const url = req.url
    const event = { ...req, reads: 0 }
    return Object.defineProperty(event, 'url', {
      enumerable: true,
      get() {
        event.reads++
        if (event.reads > 1) throw err
        return url
      },
    })
  }

  it('a url getter is read once: the fetch goes to the snapshot', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))
    const getterErr = new Error('read twice')
    let event: (RequestEvent & { reads: number }) | undefined
    const res = await request(target, {
      hooks: {
        beforeRequest: (req) => {
          event = urlReadOnce(req, getterErr)
          return event
        },
      },
    })
    expect(res.status).toBe(200)
    expect(event?.reads).toBe(1)
  })

  it('a network failure reports the snapshot’s request; onError is called with the NetworkError', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.error()))
    const getterErr = new Error('read twice')
    const onError = vi.fn()
    const trace: AttemptTrace = { threw: false }
    const err = await request(
      target,
      { hooks: { beforeRequest: (req) => urlReadOnce(req, getterErr), onError } },
      trace,
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NetworkError)
    expect((err as NetworkError).request).toEqual({ method: 'GET', url: `${base}/X` })
    expect(onError).toHaveBeenCalledOnce()
    expect(trace.threw).toBe(false)
  })

  it('a timeout stays a TimeoutError with the snapshot’s request, onError called', async () => {
    server.use(
      http.get(`${base}/X`, async () => {
        await new Promise((r) => setTimeout(r, 200))
        return HttpResponse.json({ value: [] })
      }),
    )
    const getterErr = new Error('read twice')
    const onError = vi.fn()
    const err = await request(target, {
      timeout: 30,
      hooks: { beforeRequest: (req) => urlReadOnce(req, getterErr), onError },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect((err as TimeoutError).request).toEqual({ method: 'GET', url: `${base}/X` })
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]?.[1]).toBe(err)
  })

  for (const name of ['request', 'requestStream'] as const) {
    const call = name === 'request' ? request : requestStream

    it(`${name}: an HTTP error reports the snapshot’s request`, async () => {
      server.use(http.get(`${base}/X`, () => new HttpResponse('down', { status: 503 })))
      const getterErr = new Error('read twice')
      const onError = vi.fn()
      const err = await call(target, {
        hooks: { beforeRequest: (req) => urlReadOnce(req, getterErr), onError },
      }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(HTTPError)
      expect((err as HTTPError).request).toEqual({ method: 'GET', url: `${base}/X` })
      expect(onError).toHaveBeenCalledOnce()
    })
  }

  it('a frozen event whose fields are prototype getters: the request carries its headers, later hooks a copy', async () => {
    let captured: Record<string, string> = {}
    server.use(
      http.get(`${base}/X`, ({ request }) => {
        captured = Object.fromEntries(request.headers.entries())
        return new HttpResponse('down', { status: 503 })
      }),
    )
    class Event {
      readonly #req: RequestEvent
      constructor(req: RequestEvent) {
        this.#req = req
        Object.freeze(this)
      }
      get method() {
        return this.#req.method
      }
      get url() {
        return this.#req.url
      }
      get headers() {
        return { ...this.#req.headers, 'X-Trace': 't1' }
      }
    }
    let sent: AbortSignal | undefined
    let after: RequestEvent | undefined
    let onErrorReq: RequestEvent | undefined
    const err = await request(target, {
      hooks: {
        beforeRequest: (req) => {
          sent = req.signal
          return new Event(req) as unknown as RequestEvent
        },
        afterResponse: (req) => {
          after = req
        },
        onError: (req) => {
          onErrorReq = req
        },
      },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HTTPError)
    expect(captured.authorization).toBe(auth.header)
    expect(captured['x-trace']).toBe('t1')
    expect(after).toMatchObject({ method: 'GET', url: `${base}/X`, headers: { 'X-Trace': 't1' } })
    expect(after?.signal).toBe(sent)
    expect(onErrorReq?.signal).toBe(sent)
    expect(onErrorReq?.url).toBe(`${base}/X`)
  })

  it('a frozen plain event keeps its own fields in the copy later hooks get', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))
    let after: (RequestEvent & { traceId?: string }) | undefined
    await request(target, {
      hooks: {
        beforeRequest: ({ signal: _, ...req }) => Object.freeze({ ...req, traceId: 't1' }),
        afterResponse: (req) => {
          after = req
        },
      },
    })
    expect(after?.traceId).toBe('t1')
    expect(after?.signal).toBeInstanceOf(AbortSignal)
  })

  it('a signal setter that ignores the write: later hooks get the request signal, not the event’s own', async () => {
    server.use(http.get(`${base}/X`, () => new HttpResponse('down', { status: 503 })))
    const foreign = new AbortController().signal
    let sent: AbortSignal | undefined
    let after: RequestEvent | undefined
    let onErrorReq: RequestEvent | undefined
    await request(target, {
      hooks: {
        beforeRequest: (req) => {
          sent = req.signal
          return {
            method: req.method,
            url: req.url,
            headers: req.headers,
            get signal() {
              return foreign
            },
            set signal(_: AbortSignal) {},
          }
        },
        afterResponse: (req) => {
          after = req
        },
        onError: (req) => {
          onErrorReq = req
        },
      },
    }).catch(() => {})
    expect(sent).toBeInstanceOf(AbortSignal)
    expect(after?.signal).toBe(sent)
    expect(after?.url).toBe(`${base}/X`)
    expect(onErrorReq?.signal).toBe(sent)
  })

  it('a header getter is read once, before the fetch', async () => {
    let captured: Record<string, string> = {}
    server.use(
      http.get(`${base}/X`, ({ request }) => {
        captured = Object.fromEntries(request.headers.entries())
        return HttpResponse.json({ value: [] })
      }),
    )
    let reads = 0
    await request(target, {
      hooks: {
        beforeRequest: (req) => {
          Object.defineProperty(req.headers, 'X-Token', {
            enumerable: true,
            get() {
              reads++
              if (reads > 1) throw new Error('read twice')
              return 'tok'
            },
          })
        },
      },
    })
    expect(captured['x-token']).toBe('tok')
    expect(reads).toBe(1)
  })

  it('headers returned as a Headers instance still go out', async () => {
    let captured: Record<string, string> = {}
    server.use(
      http.get(`${base}/X`, ({ request }) => {
        captured = Object.fromEntries(request.headers.entries())
        return HttpResponse.json({ value: [] })
      }),
    )
    await request(target, {
      hooks: {
        beforeRequest: (req) => ({
          ...req,
          headers: new Headers({ ...req.headers, 'X-Trace': 't1' }) as unknown as Record<string, string>,
        }),
      },
    })
    expect(captured.authorization).toBe(auth.header)
    expect(captured['x-trace']).toBe('t1')
  })

  it('an afterResponse leaving a throwing signal getter on the event: onError still runs, with the request', async () => {
    server.use(http.get(`${base}/X`, () => new HttpResponse('down', { status: 503 })))
    let onErrorReq: RequestEvent | undefined
    let sent: AbortSignal | undefined
    const err = await request(target, {
      hooks: {
        beforeRequest: (req) => {
          sent = req.signal
        },
        afterResponse: (req) => {
          Object.defineProperty(req, 'signal', {
            get() {
              throw new Error('signal getter')
            },
          })
        },
        onError: (req) => {
          onErrorReq = req
        },
      },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HTTPError)
    expect(onErrorReq?.signal).toBe(sent)
    expect(onErrorReq).toMatchObject({ method: 'GET', url: `${base}/X` })
    expect(onErrorReq?.headers.Authorization).toBe(auth.header)
  })

  it('an afterResponse freezing the event without its signal: onError gets a copy with the signal and its own fields', async () => {
    server.use(http.get(`${base}/X`, () => new HttpResponse('down', { status: 503 })))
    let onErrorReq: (RequestEvent & { traceId?: string }) | undefined
    await request(target, {
      hooks: {
        beforeRequest: (req) => ({ ...req, traceId: 't1' }),
        afterResponse: (req) => {
          delete req.signal
          Object.freeze(req)
        },
        onError: (req) => {
          onErrorReq = req
        },
      },
    }).catch(() => {})
    expect(onErrorReq?.signal).toBeInstanceOf(AbortSignal)
    expect(onErrorReq?.url).toBe(`${base}/X`)
    expect(onErrorReq?.traceId).toBe('t1')
  })

  it('a frozen event with an own url getter: the getter is read once, the copy takes the snapshot’s url', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))
    let reads = 0
    let event: RequestEvent | undefined
    let after: RequestEvent | undefined
    const res = await request(target, {
      hooks: {
        beforeRequest: ({ signal: _, ...req }) => {
          const url = req.url
          event = Object.freeze(
            Object.defineProperty({ ...req }, 'url', {
              enumerable: true,
              get() {
                reads++
                if (reads > 1) throw new Error('read twice')
                return url
              },
            }),
          )
          return event
        },
        afterResponse: (req) => {
          after = req
        },
      },
    })
    expect(res.status).toBe(200)
    expect(reads).toBe(1)
    expect(after === event).toBe(false)
    expect(after?.url).toBe(`${base}/X`)
    expect(after?.signal).toBeInstanceOf(AbortSignal)
  })

  it('a signal setter that changes the event: what it changed is sent', async () => {
    let captured: Record<string, string> = {}
    server.use(
      http.get(`${base}/X`, ({ request }) => {
        captured = Object.fromEntries(request.headers.entries())
        return HttpResponse.json({ value: [] })
      }),
    )
    await request(target, {
      hooks: {
        beforeRequest: ({ signal: _, ...req }) => {
          let signal: AbortSignal | undefined
          return {
            ...req,
            get signal(): AbortSignal {
              return signal as AbortSignal
            },
            set signal(s: AbortSignal) {
              signal = s
              req.headers = { ...req.headers, 'X-Bound': 'yes' }
            },
            get headers() {
              return req.headers
            },
          }
        },
      },
    })
    expect(captured['x-bound']).toBe('yes')
  })

  it('a copy’s headers are its own: afterResponse changing them changes neither what onError gets nor the request', async () => {
    server.use(http.get(`${base}/X`, () => new HttpResponse('down', { status: 503 })))
    let onErrorReq: RequestEvent | undefined
    await request(target, {
      hooks: {
        beforeRequest: ({ signal: _, ...req }) => Object.freeze(req),
        afterResponse: (req) => {
          req.headers.Authorization = 'changed'
          delete req.signal
          Object.freeze(req)
        },
        onError: (req) => {
          onErrorReq = req
        },
      },
    }).catch(() => {})
    expect(onErrorReq?.headers.Authorization).toBe(auth.header)
  })

  it('a header value whose conversion throws is the hook’s own error, never a NetworkError', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))
    const convErr = new Error('token unavailable')
    const onError = vi.fn()
    const trace: AttemptTrace = { threw: false }
    const err = await request(
      target,
      {
        hooks: {
          beforeRequest: (req) => {
            req.headers['X-Token'] = {
              toString() {
                throw convErr
              },
            } as unknown as string
          },
          onError,
        },
      },
      trace,
    ).catch((e: unknown) => e)
    expect(err).toBe(convErr)
    expect(trace.threw).toBe(true)
    expect(onError).not.toHaveBeenCalled()
  })

  it('headers given as pairs are read pair by pair before the fetch: a throwing value is the hook’s own error', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))
    const getterErr = new Error('token unavailable')
    const trace: AttemptTrace = { threw: false }
    const pair = ['X-Token', '']
    Object.defineProperty(pair, 1, {
      get() {
        throw getterErr
      },
    })
    const err = await request(
      target,
      {
        hooks: {
          beforeRequest: (req) => ({ ...req, headers: [pair] as unknown as Record<string, string> }),
        },
      },
      trace,
    ).catch((e: unknown) => e)
    expect(err).toBe(getterErr)
    expect(trace.threw).toBe(true)
  })

  it('a copy of an event with Headers gets Headers of its own: afterResponse changing them leaves onError’s', async () => {
    server.use(http.get(`${base}/X`, () => new HttpResponse('down', { status: 503 })))
    let after: RequestEvent | undefined
    let onErrorReq: RequestEvent | undefined
    await request(target, {
      hooks: {
        beforeRequest: ({ signal: _, ...req }) =>
          Object.freeze({ ...req, headers: new Headers(req.headers) as unknown as Record<string, string> }),
        afterResponse: (req) => {
          after = req
          ;(req.headers as unknown as Headers).set('Authorization', 'changed')
          delete req.signal
          Object.freeze(req)
        },
        onError: (req) => {
          onErrorReq = req
        },
      },
    }).catch(() => {})
    expect(after?.headers).toBeInstanceOf(Headers)
    expect((onErrorReq?.headers as unknown as Headers | undefined)?.get('Authorization')).toBe(auth.header)
  })

  it('a header value of a Symbol is the hook’s own error, as fetch would refuse it', async () => {
    const trace: AttemptTrace = { threw: false }
    const err = await request(
      target,
      {
        hooks: {
          beforeRequest: (req) => {
            req.headers['X-Bad'] = Symbol('bad') as unknown as string
          },
        },
      },
      trace,
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TypeError)
    expect(trace.threw).toBe(true)
  })

  it('the body is read before the headers: a body getter setting a header gets it sent', async () => {
    let captured: Record<string, string> = {}
    server.use(
      http.post(`${base}/X`, ({ request }) => {
        captured = Object.fromEntries(request.headers.entries())
        return HttpResponse.json({})
      }),
    )
    await request(
      { ...target, method: 'POST', body: '{}' },
      {
        hooks: {
          beforeRequest: ({ signal: _, ...req }) => {
            const headers = { ...req.headers }
            return {
              ...req,
              headers,
              get body() {
                headers['X-Digest'] = 'd1'
                return '{"a":1}'
              },
            }
          },
        },
      },
    )
    expect(captured['x-digest']).toBe('d1')
  })

  it('a getter copied onto a frozen event’s copy still runs on the event itself', async () => {
    server.use(http.get(`${base}/X`, () => HttpResponse.json({ value: [] })))
    class Traced {
      readonly #id = 't1'
      constructor(req: RequestEvent) {
        Object.assign(this, { method: req.method, url: req.url, headers: req.headers })
        Object.defineProperty(this, 'traceId', {
          enumerable: true,
          get(this: Traced) {
            return this.#id
          },
        })
        Object.freeze(this)
      }
    }
    let after: (RequestEvent & { traceId?: string }) | undefined
    await request(target, {
      hooks: {
        beforeRequest: (req) => new Traced(req) as unknown as RequestEvent,
        afterResponse: (req) => {
          after = req
        },
      },
    })
    expect(after?.traceId).toBe('t1')
    expect(after?.signal).toBeInstanceOf(AbortSignal)
  })

  it('a timeout during beforeRequest leaves the headers as asked unread: the TimeoutError stands, onError called', async () => {
    const onError = vi.fn()
    let reads = 0
    const headers = { Authorization: auth.header }
    Object.defineProperty(headers, 'X-Lazy', {
      enumerable: true,
      get() {
        reads++
        if (reads > 1) throw new Error('read twice')
        return 'v'
      },
    })
    const err = await request(
      { ...target, headers },
      {
        timeout: 30,
        hooks: {
          beforeRequest: (req) => {
            Object.defineProperty(req, 'url', {
              get() {
                throw new Error('url getter')
              },
            })
            return new Promise<void>(() => {})
          },
          onError,
        },
      },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect(onError).toHaveBeenCalledOnce()
    expect(reads).toBe(1)
  })

  it('a caller’s abort during beforeRequest leaves the event’s headers unread', async () => {
    const ctrl = new AbortController()
    let reads = 0
    const pending = request(target, {
      signal: ctrl.signal,
      hooks: {
        beforeRequest: (req) => {
          Object.defineProperty(req.headers, 'X-Signature', {
            enumerable: true,
            get() {
              reads++
              return 'sig'
            },
          })
          return new Promise<void>(() => {})
        },
      },
    }).catch((e: unknown) => e)
    ctrl.abort()
    const err = await pending
    expect((err as Error).name).toBe('AbortError')
    expect(reads).toBe(0)
  })

  it('a timeout during beforeRequest whose event getter throws still yields the TimeoutError', async () => {
    const onError = vi.fn()
    const err = await request(target, {
      timeout: 30,
      hooks: {
        beforeRequest: (req) => {
          Object.defineProperty(req, 'url', {
            get() {
              throw new Error('url getter')
            },
          })
          return new Promise<void>(() => {})
        },
        onError,
      },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TimeoutError)
    expect((err as TimeoutError).request).toEqual({ method: 'GET', url: `${base}/X` })
    expect(onError).toHaveBeenCalledOnce()
  })
})

describe('transport — a timeout that is not a finite non-negative number is refused (#352)', () => {
  const target = { method: 'GET' as const, url: `${base}/Never`, headers: { Authorization: auth.header } }
  const bad: unknown[] = [
    Number.NaN,
    -1,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '30s',
    '30000',
    null,
    true,
    {},
  ]

  for (const [name, call] of [
    ['request', request],
    ['requestStream', requestStream],
  ] as const) {
    for (const timeout of bad) {
      it(`${name}: ${String(timeout)} (${typeof timeout}) is an InvalidArgumentError before any request or hook`, async () => {
        let sent = false
        let hooked = false
        server.use(
          http.get(`${base}/Never`, () => {
            sent = true
            return HttpResponse.json({ value: [] })
          }),
        )
        const beforeRequest = (r: RequestEvent) => {
          hooked = true
          return r
        }
        const err = await call(target, { timeout: timeout as number, hooks: { beforeRequest } }).catch(
          (e: unknown) => e,
        )
        expect(err).toBeInstanceOf(InvalidArgumentError)
        expect((err as InvalidArgumentError).argument).toBe('timeout')
        expect((err as InvalidArgumentError).received).toBe(timeout)
        expect(sent).toBe(false)
        expect(hooked).toBe(false)
      })
    }
  }
})
