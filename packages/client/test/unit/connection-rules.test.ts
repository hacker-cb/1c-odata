// #345: one rule for a connection, wherever it enters — `validateConnection`, the `ODataV3Client`
// constructor, `BasicAuth`, `parseConnectionUrl`.
import {
  BasicAuth,
  clientOptionsFromConnection,
  InvalidArgumentError,
  ODataV3Client,
  parseConnectionUrl,
} from '@1c-odata/client'
import { describe, expect, it } from 'vitest'

const baseUrl = 'http://example.test/odata/standard.odata'
const auth = BasicAuth({ username: 'u', password: 'p' })

function caught(fn: () => unknown): InvalidArgumentError {
  try {
    fn()
  } catch (e) {
    if (e instanceof InvalidArgumentError) return e
    throw e
  }
  throw new Error('expected an InvalidArgumentError')
}

describe('ODataV3Client constructor — the checks of validateConnection', () => {
  it('refuses credentials in baseUrl, naming none of them', () => {
    const e = caught(
      () =>
        new ODataV3Client({
          baseUrl: 'http://leaked-user:leaked-pass@example.test/odata/standard.odata',
          auth,
          serverTimezone: 'Europe/Moscow',
        }),
    )
    expect(e.argument).toBe('opts.baseUrl')
    expect(e.message).toMatch(/must NOT contain credentials/)
    expect(e.message).not.toContain('leaked')
  })

  it('refuses a user name alone in baseUrl', () => {
    const e = caught(
      () => new ODataV3Client({ baseUrl: 'http://u@example.test/odata', auth, serverTimezone: 'Europe/Moscow' }),
    )
    expect(e.argument).toBe('opts.baseUrl')
  })

  it.each(['+03:00', '+0300', '-05'])('refuses the fixed offset %j as serverTimezone', (serverTimezone) => {
    const e = caught(() => new ODataV3Client({ baseUrl, auth, serverTimezone }))
    expect(e.argument).toBe('opts.serverTimezone')
    expect(e.received).toBe(serverTimezone)
    expect(e.message).toMatch(/^ClientOptions\.serverTimezone is a fixed UTC offset/)
  })

  it.each(['Etc/GMT-3', 'UTC', 'Asia/Novosibirsk'])('accepts the IANA name %j', (serverTimezone) => {
    expect(() => new ODataV3Client({ baseUrl, auth, serverTimezone })).not.toThrow()
  })

  it('refuses a non-string serverTimezone', () => {
    const e = caught(() => new ODataV3Client({ baseUrl, auth, serverTimezone: 42 as unknown as string }))
    expect(e.argument).toBe('opts.serverTimezone')
    expect(e.message).toMatch(/serverTimezone is required/)
  })

  it.each([
    [{ int64Mode: 'BigInt' }, 'opts.shape.int64Mode'],
    [{ dateMode: 'Date' }, 'opts.shape.dateMode'],
    ['string', 'opts.shape'],
  ])('refuses shape %j', (shape, argument) => {
    const e = caught(
      () =>
        new ODataV3Client({
          baseUrl,
          auth,
          serverTimezone: 'Europe/Moscow',
          shape: shape as unknown as { int64Mode: 'bigint' },
        }),
    )
    expect(e.argument).toBe(argument)
  })

  it('accepts a valid shape', () => {
    expect(
      () =>
        new ODataV3Client({
          baseUrl,
          auth,
          serverTimezone: 'Europe/Moscow',
          shape: { int64Mode: 'bigint', dateMode: 'string' },
        }),
    ).not.toThrow()
  })

  it('a client built from a connection with a bad shape fails at construction too', () => {
    const conn = {
      baseUrl,
      auth: { username: 'u', password: 'p' },
      serverTimezone: 'Europe/Moscow',
      shape: { int64Mode: 'BigInt' as unknown as 'bigint' },
    }
    expect(caught(() => new ODataV3Client(clientOptionsFromConnection(conn))).argument).toBe('opts.shape.int64Mode')
  })
})

describe('BasicAuth — a ":" in the user name (RFC 7617)', () => {
  it('refuses it, naming the argument and not the name', () => {
    const e = caught(() => BasicAuth({ username: 'dom:leaked-user', password: 'p' }))
    expect(e.argument).toBe('username')
    expect(e.message).toMatch(/must not contain ":"/)
    expect(e.message).not.toContain('leaked-user')
  })

  it('takes a ":" in the password', () => {
    expect(BasicAuth({ username: 'u', password: 'a:b' }).header).toBe(
      `Basic ${Buffer.from('u:a:b').toString('base64')}`,
    )
  })
})

describe('parseConnectionUrl — a ":" in the user name', () => {
  it('refuses %3A in the user name, without leaking the URL', () => {
    const e = caught(() => parseConnectionUrl('http://dom%3Aleaked-user:p@example.test/odata'))
    expect(e.argument).toBe('url')
    expect(e.message).toMatch(/must not contain ":"/)
    expect(e.message).not.toContain('leaked-user')
  })

  it('takes %3A in the password', () => {
    expect(parseConnectionUrl('http://u:a%3Ab@example.test/odata').auth).toEqual({ username: 'u', password: 'a:b' })
  })
})
