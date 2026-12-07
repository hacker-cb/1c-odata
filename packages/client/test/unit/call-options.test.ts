// One check of a call's options at the entry of every public call (#388): `signal`, `timeout` and `retry` read by
// name — an accessor of a class's prototype included — and checked before any request, on every path.
import { BasicAuth, InvalidArgumentError, ODataV3Client, type RequestOptions } from '@1c-odata/client'
import { describe, expect, it, vi } from 'vitest'
import { callOptions, DEFAULT_RETRY_POLICY, withCallOptions } from '../../src/client/options.js'
import { CATALOG_FIELDS, testIndex, withCommonSets } from '../fixtures/schema.js'

const GUID = '11111111-2222-3333-4444-555555555555'

function client1C(answer: object = { value: [] }) {
  const fetch = vi.fn(
    async () => new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } }),
  )
  const client = new ODataV3Client({
    baseUrl: 'http://1c.test/odata/standard.odata',
    auth: BasicAuth({ username: 'u', password: 'p' }),
    serverTimezone: 'Europe/Moscow',
    // `Catalog_X` with a ValueStorage `Файл`, for readStream / writeStream.
    metadataIndex: testIndex(
      withCommonSets({
        sets: { Catalog_X: { ...CATALOG_FIELDS, Файл_Base64Data: 'Edm.String', Файл_Type: 'Edm.String' } },
      }),
    ),
    fetch,
  })
  return { client, fetch }
}

async function drain(it: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of it) {
    // read to the end
  }
}

/** `opts` with `extra` added as own fields — the object itself, its prototype kept; anything else as it is. */
function plus(opts: unknown, extra: object): never {
  return (opts !== null && typeof opts === 'object' ? Object.assign(opts, extra) : opts) as never
}

/** Every public call that takes `RequestOptions` (or a type extending it), each given `opts` as it stands. */
const PATHS: [string, (c: ODataV3Client, opts: never) => Promise<unknown>][] = [
  ['query().get', (c, o) => c.query('Catalog_X').get(o)],
  ['query().count', (c, o) => c.query('Catalog_X').count(o)],
  ['query().raw', (c, o) => c.query('Catalog_X').raw(o)],
  ['query().stream', (c, o) => drain(c.query('Catalog_X').stream(o))],
  ['query().pages', (c, o) => drain(c.query('Catalog_X').pages(o))],
  ['query().pages checked', (c, o) => drain(c.query('Catalog_X').pages(plus(o, { consistency: 'checked' })))],
  ['entity().create', (c, o) => c.entity('Catalog_X').create({ Code: '1' }, o)],
  ['entity(key).get', (c, o) => c.entity('Catalog_X', GUID).get(o)],
  ['entity(key).patch', (c, o) => c.entity('Catalog_X', GUID).patch({ Code: '1' }, o)],
  ['entity(key).put', (c, o) => c.entity('Catalog_X', GUID).put({ Code: '1' }, o)],
  ['entity(key).delete', (c, o) => c.entity('Catalog_X', GUID).delete(o)],
  ['entity(key).markForDeletion', (c, o) => c.entity('Catalog_X', GUID).markForDeletion(o)],
  ['entity(key).readStream', (c, o) => c.entity('Catalog_X', GUID).readStream('Файл', o)],
  [
    'entity(key).writeStream',
    (c, o) => c.entity('Catalog_X', GUID).writeStream('Файл', { contentType: 'text/plain', base64Data: '' }, o),
  ],
  ['register().balance', (c, o) => c.register('AccumulationRegister_X').balance({}, o)],
  ['register().balance count', (c, o) => c.register('AccumulationRegister_X').balance({}, plus(o, { count: true }))],
]

/** The error a call ends with — never its value. */
async function failure(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => {
      throw new Error('the call succeeded')
    },
    (e: unknown) => e,
  )
}

describe('every public call checks its options at the entry, nothing sent (#388)', () => {
  it.each(PATHS)('%s: a signal that is no AbortSignal', async (_name, call) => {
    const { client, fetch } = client1C()
    const e = await failure(() => call(client, { signal: 'stop' } as never))
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('signal')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(PATHS)('%s: an invalid timeout', async (_name, call) => {
    const { client, fetch } = client1C()
    const e = await failure(() => call(client, { timeout: '30s' } as never))
    expect((e as InvalidArgumentError).argument).toBe('timeout')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(PATHS)('%s: an invalid retry policy — on a single-attempt call too', async (_name, call) => {
    const { client, fetch } = client1C()
    const e = await failure(() => call(client, { retry: { ...DEFAULT_RETRY_POLICY, maxRetries: Number.NaN } } as never))
    expect((e as InvalidArgumentError).argument).toBe('retry.maxRetries')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(PATHS)('%s: null options', async (_name, call) => {
    const { client, fetch } = client1C()
    const e = await failure(() => call(client, null as never))
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('opts')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(PATHS)(
    '%s: a signal getter on a class’s prototype is honoured — aborted, nothing sent',
    async (_name, call) => {
      const { client, fetch } = client1C()
      class Opts {
        get signal(): AbortSignal {
          return AbortSignal.abort(new Error('stop'))
        }
      }
      const e = await failure(() => call(client, new Opts() as never))
      expect((e as Error).message).toBe('stop')
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it.each(PATHS)('%s: a timeout getter on a class’s prototype is read and checked', async (_name, call) => {
    const { client, fetch } = client1C()
    class Opts {
      get timeout(): number {
        return -1
      }
    }
    const e = await failure(() => call(client, new Opts() as never))
    expect((e as InvalidArgumentError).argument).toBe('timeout')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(PATHS)(
    '%s: a getter that throws — an InvalidArgumentError naming it, its error the cause',
    async (_name, call) => {
      const { client, fetch } = client1C()
      const boom = new Error('boom')
      const opts = Object.defineProperty({}, 'retry', {
        get() {
          throw boom
        },
      })
      const e = await failure(() => call(client, opts as never))
      expect(e).toBeInstanceOf(InvalidArgumentError)
      expect((e as InvalidArgumentError).argument).toBe('retry')
      expect((e as Error).cause).toBe(boom)
      expect(fetch).not.toHaveBeenCalled()
    },
  )
})

describe('a register method checks its options before it reads its arguments (#405)', () => {
  /** Arguments whose `Period` getter throws — read by a method before its options were checked, it would win. */
  function throwingArgs(): never {
    return Object.defineProperty({}, 'Period', {
      enumerable: true,
      get() {
        throw new Error('args read')
      },
    }) as never
  }

  const METHODS: [string, (c: ODataV3Client, opts: never) => Promise<unknown>][] = [
    ['balance', (c, o) => c.register('AccumulationRegister_X').balance(throwingArgs(), o)],
    ['turnovers', (c, o) => c.register('AccumulationRegister_X').turnovers(throwingArgs(), o)],
    ['balanceAndTurnovers', (c, o) => c.register('AccumulationRegister_X').balanceAndTurnovers(throwingArgs(), o)],
    ['sliceFirst', (c, o) => c.register('InformationRegister_X').sliceFirst(throwingArgs(), o)],
    ['sliceLast', (c, o) => c.register('InformationRegister_X').sliceLast(throwingArgs(), o)],
    ['drCrTurnovers', (c, o) => c.register('AccountingRegister_X').drCrTurnovers(throwingArgs(), o)],
    ['extDimensions', (c, o) => c.register('AccountingRegister_X').extDimensions(o)],
    [
      'recordsWithExtDimensions',
      (c, o) => c.register('AccountingRegister_X').recordsWithExtDimensions(throwingArgs(), o),
    ],
  ]

  it.each(METHODS)(
    '%s(args, null): the InvalidArgumentError of opts, not the args getter’s error',
    async (_n, call) => {
      const { client, fetch } = client1C()
      const e = await failure(() => call(client, null as never))
      expect(e).toBeInstanceOf(InvalidArgumentError)
      expect((e as InvalidArgumentError).argument).toBe('opts')
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it.each(METHODS)('%s: a valid timeout getter is read once for the whole call', async (_n, call) => {
    const { client } = client1C()
    let reads = 0
    // Valid, so the call goes on past the check at its entry — a second read further on would count.
    class Opts {
      get timeout(): number {
        reads++
        return 5000
      }
    }
    await failure(() => call(client, new Opts() as never))
    expect(reads).toBe(1)
  })
})

describe('each option is read once (#388 review)', () => {
  it('a signal getter is read once for the whole call', async () => {
    const { client } = client1C()
    let reads = 0
    const signal = new AbortController().signal
    class Opts {
      get signal(): AbortSignal {
        reads++
        return signal
      }
    }
    await client.query('Catalog_X').get(new Opts())
    expect(reads).toBe(1)
  })

  it('consistency is read once: a getter cannot turn the checked read off after its check', async () => {
    const { client, fetch } = client1C()
    let reads = 0
    const opts = {
      get consistency(): 'checked' | undefined {
        return reads++ === 0 ? 'checked' : undefined
      },
    }
    // The stub answers the count with no number: the read fails there — after asking for it.
    await failure(() => drain(client.query('Catalog_X').pages(opts as never)))
    expect(reads).toBe(1)
    // A checked read counts the set first.
    expect(String((fetch.mock.calls[0] as unknown[] | undefined)?.[0])).toContain('/$count')
  })

  it('a retry policy field whose getter throws is an InvalidArgumentError naming it', async () => {
    const { client, fetch } = client1C()
    const boom = new Error('boom')
    const retry = Object.defineProperty({ ...DEFAULT_RETRY_POLICY }, 'maxRetries', {
      get() {
        throw boom
      },
    })
    const e = await failure(() => client.query('Catalog_X').get({ retry }))
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('retry.maxRetries')
    expect((e as Error).cause).toBe(boom)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a signal whose prototype cannot be read (a Proxy trap throwing) is refused as no signal', () => {
    const odd = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('trap')
        },
      },
    )
    expect(() => callOptions({ signal: odd })).toThrow(InvalidArgumentError)
  })
})

describe('expectVersion beside the call options (#388)', () => {
  it('an expectVersion that is no string fails before the version check is sent', async () => {
    const { client, fetch } = client1C()
    const e = await failure(() => client.entity('Catalog_X', GUID).patch({ Code: '1' }, { expectVersion: 1n as never }))
    expect((e as InvalidArgumentError).argument).toBe('expectVersion')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a signal that is no AbortSignal fails before the version check is sent', async () => {
    const { client, fetch } = client1C()
    const e = await failure(() =>
      client.entity('Catalog_X', GUID).patch({ Code: '1' }, { expectVersion: 'v1', signal: 1 as never }),
    )
    expect((e as InvalidArgumentError).argument).toBe('signal')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('an expectVersion getter on a class’s prototype is read: the check is made', async () => {
    const { client, fetch } = client1C({ DataVersion: 'v2' })
    class Opts {
      get expectVersion(): string {
        return 'v1'
      }
    }
    // The check's GET answers another `DataVersion`: a ConcurrencyError, the write never sent.
    const e = await failure(() => client.entity('Catalog_X', GUID).patch({ Code: '1' }, new Opts()))
    expect((e as Error).name).toBe('ConcurrencyError')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('callOptions', () => {
  it('no options are the shared empty ones', () => {
    expect(callOptions(undefined)).toEqual({})
    expect(Object.isFrozen(callOptions(undefined))).toBe(true)
  })

  it('keeps signal, timeout and retry alone, own and frozen; the policy a copy', () => {
    const signal = new AbortController().signal
    const retry = { ...DEFAULT_RETRY_POLICY, retryableStatuses: [503] }
    const given: RequestOptions & { expectVersion: string; hooks: object } = {
      signal,
      timeout: 5,
      retry,
      expectVersion: 'v',
      hooks: {},
    }
    const call = callOptions(given)
    expect(Object.keys(call).sort()).toEqual(['retry', 'signal', 'timeout'])
    expect(Object.isFrozen(call)).toBe(true)
    expect(call.signal).toBe(signal)
    expect(call.retry).not.toBe(retry)
    retry.retryableStatuses.push(502)
    expect((call.retry as typeof retry).retryableStatuses).toEqual([503])
  })

  it('leaves out what the call left undefined, retry: false kept', () => {
    expect(callOptions({ timeout: undefined, retry: false })).toEqual({ retry: false })
  })

  it.each([
    ['a string', 'x'],
    ['a number', 1],
    ['a function', () => {}],
  ])('refuses %s as the options', (_n, v) => {
    expect(() => callOptions(v)).toThrow(InvalidArgumentError)
  })

  it('withCallOptions replaces the signal and the retry, checking the signal', () => {
    const call = callOptions({ timeout: 7 })
    const signal = new AbortController().signal
    expect(withCallOptions(call, { signal, retry: false })).toEqual({ timeout: 7, signal, retry: false })
    expect(() => withCallOptions(call, { signal: {} as AbortSignal })).toThrow(InvalidArgumentError)
  })
})
