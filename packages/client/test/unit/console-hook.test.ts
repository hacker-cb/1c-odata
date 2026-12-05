import { consoleHook, HTTPError, type RequestEvent, type ResponseEvent, type Schema } from '@1c-odata/client'
import { describe, expect, it, vi } from 'vitest'

describe('consoleHook', () => {
  it('logs request line on beforeRequest', async () => {
    const out: string[] = []
    const writeFn = vi.fn((s: string) => {
      out.push(s)
    })
    const hooks = consoleHook({ writeFn })
    const req: RequestEvent = { method: 'GET', url: 'http://x/Catalog_X?$top=10', headers: {} }
    await hooks.beforeRequest!(req)
    expect(out.join('')).toContain('→ GET')
    expect(out.join('')).toContain('Catalog_X')
  })

  it('logs status + duration on afterResponse', async () => {
    const out: string[] = []
    const writeFn = vi.fn((s: string) => {
      out.push(s)
    })
    const hooks = consoleHook({ writeFn })
    const req: RequestEvent = { method: 'GET', url: 'http://x/Catalog_X', headers: {} }
    const res: ResponseEvent = { status: 200, statusText: 'OK', headers: {}, body: '{"value":[]}', durationMs: 127 }
    await hooks.afterResponse!(req, res)
    expect(out.join('')).toContain('← 200')
    expect(out.join('')).toContain('127ms')
  })

  it('truncates body to maxBodyChars', async () => {
    const out: string[] = []
    const writeFn = vi.fn((s: string) => {
      out.push(s)
    })
    const hooks = consoleHook({ logBodies: true, maxBodyChars: 10, writeFn })
    const req: RequestEvent = { method: 'POST', url: 'http://x/Catalog_X', headers: {}, body: '{"a":"verylongbody"}' }
    await hooks.beforeRequest!(req)
    expect(out.some((l) => l.includes('verylongbody'))).toBe(false)
    expect(out.some((l) => l.includes('…'))).toBe(true)
  })

  it('logs error class and code on onError', async () => {
    const out: string[] = []
    const writeFn = vi.fn((s: string) => {
      out.push(s)
    })
    const hooks = consoleHook({ writeFn })
    const req: RequestEvent = { method: 'GET', url: 'http://x/Catalog_X', headers: {} }
    const err = new HTTPError('HTTP 500 Internal Server Error: X', {
      status: 500,
      statusText: 'Internal Server Error',
      code: '-1',
      errorFormat: 'json',
      odata: { code: '-1', message: 'X' },
    })
    await hooks.onError!(req, err)
    expect(out.join('')).toContain('HTTPError')
    expect(out.join('')).toContain('-1')
  })

  it('omits code= for a no-envelope HTTPError but still prints status', async () => {
    const out: string[] = []
    const writeFn = vi.fn((s: string) => {
      out.push(s)
    })
    const hooks = consoleHook({ writeFn })
    const req: RequestEvent = { method: 'GET', url: 'http://x/Bad', headers: {} }
    const err = new HTTPError('HTTP 404 Not Found: server returned no OData error envelope', {
      status: 404,
      statusText: 'Not Found',
      errorFormat: 'none',
      rawBody: '<html>404</html>',
    })
    await hooks.onError!(req, err)
    expect(out.join('')).toContain('404')
    expect(out.join('')).not.toContain('code=')
  })

  it('logs schemaRefreshed: the cause, the reply’s set and fields, both load times — no fingerprint hashed', () => {
    const out: string[] = []
    const hooks = consoleHook({ writeFn: (s) => void out.push(s) })
    const snapshot = (loadedAt: number): Schema =>
      ({
        key: 'k',
        index: {} as Schema['index'],
        loadedAt,
        get fingerprint(): never {
          throw new Error('not to be read')
        },
      }) as Schema
    hooks.schemaRefreshed?.({ key: 'k', previous: snapshot(0), current: snapshot(86_400_000), cause: 'source' })
    hooks.schemaRefreshed?.({
      key: 'k',
      previous: snapshot(0),
      current: snapshot(1000),
      cause: 'response',
      entitySet: 'Catalog_X',
      fields: ['Новое'],
    })
    expect(out[0]).toBe(
      '[1c-odata] ↻ schema refreshed (source): loaded 1970-01-01T00:00:00.000Z → 1970-01-02T00:00:00.000Z\n',
    )
    expect(out[1]).toContain('(response Catalog_X [Новое])')
  })
})
