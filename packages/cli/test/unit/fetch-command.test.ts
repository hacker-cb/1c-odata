import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HTTPError, ODataError } from '@1c-odata/client'
import * as metadata from '@1c-odata/metadata'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runFetch } from '../../src/commands/fetch.js'
import { rejection } from './_helpers.js'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())

let tmp: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), '1c-odata-fetch-cmd-'))
  server.resetHandlers()
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

describe('runFetch', () => {
  it('writes <metadataDir>/<target>.xml for each target', async () => {
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.text('<edmx:Edmx>X</edmx:Edmx>', { status: 200 }),
      ),
      http.get('http://other.test/odata/$metadata', () =>
        HttpResponse.text('<edmx:Edmx>Y</edmx:Edmx>', { status: 200 }),
      ),
    )
    await runFetch({
      cwd: tmp,
      config: {
        metadataDir: './metadata',
        fetchTimeout: 30_000,
        targets: {
          x: {
            connection: {
              baseUrl: 'http://example.test/odata',
              auth: { username: 'u', password: 'p' },
              serverTimezone: 'Europe/Moscow',
            },
          },
          y: {
            connection: {
              baseUrl: 'http://other.test/odata',
              auth: { username: 'u2', password: 'p2' },
              serverTimezone: 'Europe/Moscow',
            },
          },
        },
      },
    })
    expect(readFileSync(join(tmp, 'metadata/x.xml'), 'utf8')).toBe('<edmx:Edmx>X</edmx:Edmx>')
    expect(readFileSync(join(tmp, 'metadata/y.xml'), 'utf8')).toBe('<edmx:Edmx>Y</edmx:Edmx>')
  })

  it('filters to a single target when "target" option is set', async () => {
    let xCalled = 0
    let yCalled = 0
    server.use(
      http.get('http://example.test/odata/$metadata', () => {
        xCalled++
        return HttpResponse.text('<edmx:Edmx>X</edmx:Edmx>', { status: 200 })
      }),
      http.get('http://other.test/odata/$metadata', () => {
        yCalled++
        return HttpResponse.text('<edmx:Edmx>Y</edmx:Edmx>', { status: 200 })
      }),
    )
    await runFetch({
      cwd: tmp,
      target: 'x',
      config: {
        targets: {
          x: {
            connection: {
              baseUrl: 'http://example.test/odata',
              auth: { username: 'u', password: 'p' },
              serverTimezone: 'Europe/Moscow',
            },
          },
          y: {
            connection: {
              baseUrl: 'http://other.test/odata',
              auth: { username: 'u2', password: 'p2' },
              serverTimezone: 'Europe/Moscow',
            },
          },
        },
      },
    })
    expect(xCalled).toBe(1)
    expect(yCalled).toBe(0)
  })

  it('throws when filter names an unknown target', async () => {
    await expect(
      runFetch({
        cwd: tmp,
        target: 'nope',
        config: {
          targets: {
            x: {
              connection: {
                baseUrl: 'http://example.test/odata',
                auth: { username: 'u', password: 'p' },
                serverTimezone: 'Europe/Moscow',
              },
            },
          },
        },
      }),
    ).rejects.toThrow(/target "nope" not found/i)
  })

  it('wraps HTTP errors with the target name', async () => {
    server.use(
      http.get('http://example.test/odata/$metadata', () => HttpResponse.text('Server Error', { status: 500 })),
    )
    await expect(
      runFetch({
        cwd: tmp,
        config: {
          targets: {
            x: {
              connection: {
                baseUrl: 'http://example.test/odata',
                auth: { username: 'u', password: 'p' },
                serverTimezone: 'Europe/Moscow',
              },
            },
          },
        },
      }),
    ).rejects.toThrow(/target "x".*500/i)
  })

  it('prefixes the target even where the quoted body holds its name in quotes', async () => {
    // A 503 problem+json quotes `"status"`: the prefix is decided by a record, not by searching the message.
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.json(
          { status: 503, title: 'Unavailable' },
          {
            status: 503,
            headers: { 'content-type': 'application/problem+json' },
          },
        ),
      ),
    )
    const err = await rejection(
      runFetch({
        cwd: tmp,
        config: {
          fetchRetry: false,
          targets: {
            status: {
              connection: {
                baseUrl: 'http://example.test/odata',
                auth: { username: 'u', password: 'p' },
                serverTimezone: 'Europe/Moscow',
              },
            },
          },
        },
      }),
    )
    expect(err).toBeInstanceOf(HTTPError)
    const prefix = 'fetch failed for target "status": '
    expect(err.message.startsWith(`${prefix}HTTP 503`)).toBe(true)
    // The case of the finding: the message past the prefix quotes the body, `"status"` included.
    expect(err.message.slice(prefix.length)).toContain('"status"')
  })

  it('a non-EDMX body holding the target name in quotes still gets the prefix', async () => {
    server.use(http.get('http://example.test/odata/$metadata', () => HttpResponse.text('<html>"trade" portal</html>')))
    const err = await rejection(
      runFetch({
        cwd: tmp,
        config: {
          targets: {
            trade: {
              connection: {
                baseUrl: 'http://example.test/odata',
                auth: { username: 'u', password: 'p' },
                serverTimezone: 'Europe/Moscow',
              },
            },
          },
        },
      }),
    )
    expect(err.message).toMatch(/^fetch failed for target "trade": Expected an EDMX/)
  })

  it('attempts every target even when one fails (best-effort)', async () => {
    // x fails (500), y succeeds. Best-effort: y must still be written even
    // though x failed, and the thrown error names the failing target.
    server.use(
      http.get('http://example.test/odata/$metadata', () => HttpResponse.text('Server Error', { status: 500 })),
      http.get('http://other.test/odata/$metadata', () =>
        HttpResponse.text('<edmx:Edmx>Y</edmx:Edmx>', { status: 200 }),
      ),
    )
    const err = await rejection(
      runFetch({
        cwd: tmp,
        config: {
          metadataDir: './metadata',
          targets: {
            x: {
              connection: {
                baseUrl: 'http://example.test/odata',
                auth: { username: 'u', password: 'p' },
                serverTimezone: 'Europe/Moscow',
              },
            },
            y: {
              connection: {
                baseUrl: 'http://other.test/odata',
                auth: { username: 'u2', password: 'p2' },
                serverTimezone: 'Europe/Moscow',
              },
            },
          },
        },
      }),
    )
    expect(err.message).toMatch(/target "x".*500/i)
    // y was still fetched despite x failing (best-effort, not fail-fast).
    expect(readFileSync(join(tmp, 'metadata/y.xml'), 'utf8')).toBe('<edmx:Edmx>Y</edmx:Edmx>')
  })

  it('downloads targets concurrently rather than serially', async () => {
    // Hold x's response until y's request lands — only possible if the two
    // downloads overlap. A serial loop would await x before issuing y, so this
    // would deadlock (and time out) instead of passing.
    let releaseX: (() => void) | undefined
    const xHeld = new Promise<void>((resolve) => {
      releaseX = resolve
    })
    let yRequested = false
    server.use(
      http.get('http://example.test/odata/$metadata', async () => {
        await xHeld
        return HttpResponse.text('<edmx:Edmx>X</edmx:Edmx>', { status: 200 })
      }),
      http.get('http://other.test/odata/$metadata', () => {
        yRequested = true
        releaseX?.()
        return HttpResponse.text('<edmx:Edmx>Y</edmx:Edmx>', { status: 200 })
      }),
    )
    await runFetch({
      cwd: tmp,
      config: {
        targets: {
          x: {
            connection: {
              baseUrl: 'http://example.test/odata',
              auth: { username: 'u', password: 'p' },
              serverTimezone: 'Europe/Moscow',
            },
          },
          y: {
            connection: {
              baseUrl: 'http://other.test/odata',
              auth: { username: 'u2', password: 'p2' },
              serverTimezone: 'Europe/Moscow',
            },
          },
        },
      },
    })
    expect(yRequested).toBe(true)
    expect(readFileSync(join(tmp, 'metadata/x.xml'), 'utf8')).toBe('<edmx:Edmx>X</edmx:Edmx>')
    expect(readFileSync(join(tmp, 'metadata/y.xml'), 'utf8')).toBe('<edmx:Edmx>Y</edmx:Edmx>')
  })

  it('rethrows the first failure in target order when multiple targets fail', async () => {
    // x (first) → 500, y (second) → 503. Both fail, but the surfaced error must
    // be x's (lowest target index), not whichever download settled first.
    let yRequested = false
    server.use(
      http.get('http://example.test/odata/$metadata', () => HttpResponse.text('boom', { status: 500 })),
      http.get('http://other.test/odata/$metadata', () => {
        yRequested = true
        return HttpResponse.text('boom', { status: 503 })
      }),
    )
    const err = await rejection(
      runFetch({
        cwd: tmp,
        config: {
          targets: {
            x: {
              connection: {
                baseUrl: 'http://example.test/odata',
                auth: { username: 'u', password: 'p' },
                serverTimezone: 'Europe/Moscow',
              },
            },
            y: {
              connection: {
                baseUrl: 'http://other.test/odata',
                auth: { username: 'u2', password: 'p2' },
                serverTimezone: 'Europe/Moscow',
              },
            },
          },
        },
      }),
    )
    expect(err.message).toMatch(/target "x".*500/i)
    expect(err.message).not.toMatch(/503/) // y's later failure must not mask x's
    expect(yRequested).toBe(true) // y still attempted despite x failing
  })

  it('preserves typed-error identity when prepending the target name (STABILITY.md contract)', async () => {
    // Real 1С error shape: status 4xx/5xx + JSON `odata.error` body — that's
    // what makes `mapResponseToError` read the envelope's code and message
    // rather than fall back to a no-envelope HTTPError. Use 400 here so the
    // `code: '0'` doesn't collide with the 500+code='-1' BusinessError dispatch.
    server.use(
      http.get('http://example.test/odata/$metadata', () =>
        HttpResponse.json(
          { 'odata.error': { code: '0', message: { value: 'Bad Request' } } },
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      ),
    )
    const err = await rejection(
      runFetch({
        cwd: tmp,
        config: {
          targets: {
            x: {
              connection: {
                baseUrl: 'http://example.test/odata',
                auth: { username: 'u', password: 'p' },
                serverTimezone: 'Europe/Moscow',
              },
            },
          },
        },
      }),
    )
    expect(err).toBeInstanceOf(HTTPError)
    expect(err).toBeInstanceOf(ODataError)
    expect(err.message).toMatch(/target "x"/)
    expect((err as HTTPError).status).toBe(400)
  })

  it('passes per-target fetchTimeout to fetchMetadataXml (override beats config default)', async () => {
    const spy = vi.spyOn(metadata, 'fetchMetadataXml').mockResolvedValueOnce('<edmx:Edmx/>')
    await runFetch({
      cwd: tmp,
      config: {
        fetchTimeout: 10_000,
        targets: {
          x: {
            connection: {
              baseUrl: 'http://example.test/odata',
              auth: { username: 'u', password: 'p' },
              serverTimezone: 'Europe/Moscow',
            },
            fetchTimeout: 60_000,
          },
        },
      },
    })
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0]?.[0]?.timeout).toBe(60_000)
    spy.mockRestore()
  })

  // `runFetch` takes a config from code too: `null` is refused at either level, not
  // replaced by the next default (#352) — before any download.
  it('refuses a null or non-numeric fetchTimeout at either level before any download (#352)', async () => {
    const spy = vi.spyOn(metadata, 'fetchMetadataXml').mockResolvedValue('<edmx:Edmx/>')
    const connection = {
      baseUrl: 'http://example.test/odata',
      auth: { username: 'u', password: 'p' },
      serverTimezone: 'Europe/Moscow',
    }
    for (const bad of [null, '30s', Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      const atConfig = await rejection(
        runFetch({ cwd: tmp, config: { fetchTimeout: bad as number, targets: { x: { connection } } } }),
      )
      expect(atConfig).toMatchObject({ name: 'InvalidArgumentError', argument: 'fetchTimeout' })
      const atTarget = await rejection(
        runFetch({
          cwd: tmp,
          config: { fetchTimeout: 10_000, targets: { x: { connection, fetchTimeout: bad as number } } },
        }),
      )
      expect(atTarget).toMatchObject({ name: 'InvalidArgumentError', argument: 'fetchTimeout' })
      expect((atTarget as Error).message).toMatch(/^Target "x": /)
    }
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('passes fetchTimeout 0 through as no timeout', async () => {
    const spy = vi.spyOn(metadata, 'fetchMetadataXml').mockResolvedValueOnce('<edmx:Edmx/>')
    await runFetch({
      cwd: tmp,
      config: {
        fetchTimeout: 0,
        targets: {
          x: {
            connection: {
              baseUrl: 'http://example.test/odata',
              auth: { username: 'u', password: 'p' },
              serverTimezone: 'Europe/Moscow',
            },
          },
        },
      },
    })
    expect(spy.mock.calls[0]?.[0]?.timeout).toBe(0)
    spy.mockRestore()
  })

  it('falls back to config-level fetchTimeout when no per-target override is set', async () => {
    const spy = vi.spyOn(metadata, 'fetchMetadataXml').mockResolvedValueOnce('<edmx:Edmx/>')
    await runFetch({
      cwd: tmp,
      config: {
        fetchTimeout: 10_000,
        targets: {
          x: {
            connection: {
              baseUrl: 'http://example.test/odata',
              auth: { username: 'u', password: 'p' },
              serverTimezone: 'Europe/Moscow',
            },
          },
        },
      },
    })
    expect(spy.mock.calls[0]?.[0]?.timeout).toBe(10_000)
    spy.mockRestore()
  })
  describe('fetchRetry (#310)', () => {
    const conn = {
      baseUrl: 'http://example.test/odata',
      auth: { username: 'u', password: 'p' },
      serverTimezone: 'Europe/Moscow',
    }
    const policy = { ...metadata.DEFAULT_METADATA_RETRY_POLICY, maxRetries: 1 }

    async function retryPassed(config: Parameters<typeof runFetch>[0]['config']): Promise<unknown> {
      const spy = vi.spyOn(metadata, 'fetchMetadataXml').mockResolvedValueOnce('<edmx:Edmx/>')
      try {
        await runFetch({ cwd: tmp, config })
        expect(spy).toHaveBeenCalledOnce()
        const args = spy.mock.calls[0]?.[0]
        return args && 'retry' in args ? args.retry : 'absent'
      } finally {
        spy.mockRestore()
      }
    }

    it('passes no retry when none is configured — fetchMetadataXml keeps its default', async () => {
      expect(await retryPassed({ targets: { x: { connection: conn } } })).toBe('absent')
    })

    it('passes the config-level fetchRetry', async () => {
      expect(await retryPassed({ fetchRetry: policy, targets: { x: { connection: conn } } })).toEqual(policy)
      expect(await retryPassed({ fetchRetry: false, targets: { x: { connection: conn } } })).toBe(false)
    })

    it('a per-target fetchRetry beats the config-level one, false included', async () => {
      expect(await retryPassed({ fetchRetry: policy, targets: { x: { connection: conn, fetchRetry: false } } })).toBe(
        false,
      )
      expect(
        await retryPassed({ fetchRetry: false, targets: { x: { connection: conn, fetchRetry: policy } } }),
      ).toEqual(policy)
    })

    // Refused before any download now, as loadConfig refuses it (#346) — still not replaced by the config-level policy.
    it('a per-target null is refused, not replaced by the config-level policy', async () => {
      const err = await rejection(
        runFetch({
          cwd: tmp,
          config: { fetchRetry: policy, targets: { x: { connection: conn, fetchRetry: null as unknown as false } } },
        }),
      )
      expect(err).toMatchObject({ name: 'InvalidArgumentError', argument: 'fetchRetry' })
      expect((err as Error).message).toMatch(/^Target "x": /)
    })

    it('fetchRetry: false makes a single attempt against a 503', async () => {
      let n = 0
      server.use(
        http.get('http://example.test/odata/$metadata', () => {
          n++
          return HttpResponse.text('down', { status: 503 })
        }),
      )
      const err = await rejection(
        runFetch({ cwd: tmp, config: { fetchRetry: false, targets: { x: { connection: conn } } } }),
      )
      expect((err as HTTPError).status).toBe(503)
      expect(n).toBe(1)
    })
  })
})
