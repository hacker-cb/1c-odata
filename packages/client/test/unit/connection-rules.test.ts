// #345: one rule for a connection, wherever it enters — `validateConnection`, the `ODataV3Client`
// constructor, `BasicAuth`, `parseConnectionUrl`.
import {
  BasicAuth,
  clientOptionsFromConnection,
  connectionAuth,
  InvalidArgumentError,
  ODataV3Client,
  parseConnectionUrl,
} from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { TEST_INDEX } from '../fixtures/schema.js'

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
          metadataIndex: TEST_INDEX,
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
      () =>
        new ODataV3Client({
          metadataIndex: TEST_INDEX,
          baseUrl: 'http://u@example.test/odata',
          auth,
          serverTimezone: 'Europe/Moscow',
        }),
    )
    expect(e.argument).toBe('opts.baseUrl')
  })

  it.each(['+03:00', '+0300', '-05'])('refuses the fixed offset %j as serverTimezone', (serverTimezone) => {
    const e = caught(() => new ODataV3Client({ metadataIndex: TEST_INDEX, baseUrl, auth, serverTimezone }))
    expect(e.argument).toBe('opts.serverTimezone')
    expect(e.received).toBe(serverTimezone)
    expect(e.message).toMatch(/^ClientOptions\.serverTimezone is a fixed UTC offset/)
  })

  it.each(['Etc/GMT-3', 'UTC', 'Asia/Novosibirsk'])('accepts the IANA name %j', (serverTimezone) => {
    expect(() => new ODataV3Client({ metadataIndex: TEST_INDEX, baseUrl, auth, serverTimezone })).not.toThrow()
  })

  it('refuses a non-string serverTimezone', () => {
    const e = caught(
      () => new ODataV3Client({ metadataIndex: TEST_INDEX, baseUrl, auth, serverTimezone: 42 as unknown as string }),
    )
    expect(e.argument).toBe('opts.serverTimezone')
    expect(e.message).toMatch(/serverTimezone is required/)
  })

  it.each([
    [{ int64Mode: 'BigInt' }, 'opts.shape.int64Mode'],
    [{ decimalMode: 'Number' }, 'opts.shape.decimalMode'],
    // 0.14 removed it: refused, never ignored.
    [{ dateMode: 'string' }, 'opts.shape.dateMode'],
    ['string', 'opts.shape'],
  ])('refuses shape %j', (shape, argument) => {
    const e = caught(
      () =>
        new ODataV3Client({
          metadataIndex: TEST_INDEX,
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
          metadataIndex: TEST_INDEX,
          baseUrl,
          auth,
          serverTimezone: 'Europe/Moscow',
          shape: { int64Mode: 'bigint', decimalMode: 'string' },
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
    expect(
      caught(() => new ODataV3Client({ ...clientOptionsFromConnection(conn), metadataIndex: TEST_INDEX })).argument,
    ).toBe('opts.shape.int64Mode')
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

describe('ODataV3Client constructor — what it keeps is what it checked', () => {
  it('refuses an auth that is no built header — a bare { username, password }', () => {
    const e = caught(
      () =>
        new ODataV3Client({
          metadataIndex: TEST_INDEX,
          baseUrl,
          auth: { username: 'u', password: 'p' } as never,
          serverTimezone: 'Europe/Moscow',
        }),
    )
    expect(e.argument).toBe('opts.auth')
    expect(e.message).toMatch(/BasicAuth\(\{ username, password \}\)/)
  })

  it('reads serverTimezone and shape once', () => {
    let tzReads = 0
    let shapeReads = 0
    const opts = {
      metadataIndex: TEST_INDEX,
      baseUrl,
      auth,
      get serverTimezone() {
        return tzReads++ === 0 ? 'Europe/Moscow' : 'Mars/Phobos'
      },
      get shape() {
        return shapeReads++ === 0 ? { int64Mode: 'bigint' as const } : { int64Mode: 'BigInt' as never }
      },
    }
    const client = new ODataV3Client(opts)
    expect(client.serverTimezone).toBe('Europe/Moscow')
    expect(client.shape).toEqual({ int64Mode: 'bigint' })
  })

  it('takes a null shape as none', () => {
    const client = new ODataV3Client({
      metadataIndex: TEST_INDEX,
      baseUrl,
      auth,
      serverTimezone: 'Europe/Moscow',
      shape: null as never,
    })
    expect(client.shape).toBeUndefined()
  })
})

describe('BasicAuth / connectionAuth — the argument named', () => {
  it.each([
    [{ password: 'p' }, 'username'],
    [{ username: 'u' }, 'password'],
  ])('BasicAuth refuses %j — a value that is no string would be encoded as "undefined"', (creds, argument) => {
    expect(caught(() => BasicAuth(creds as never)).argument).toBe(argument)
  })

  it('connectionAuth names the Connection field, auth.username', () => {
    expect(caught(() => connectionAuth({ auth: { username: 'a:b', password: 'p' } })).argument).toBe('auth.username')
  })

  it('BasicAuth encodes the user name it checked', () => {
    let reads = 0
    const creds = {
      get username() {
        return reads++ === 0 ? 'u' : 'a:b'
      },
      password: 'p',
    }
    expect(BasicAuth(creds).header).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
  })

  it('parseConnectionUrl names the URL user name', () => {
    expect(caught(() => parseConnectionUrl('http://a%3Ab:p@example.test/odata')).message).toMatch(
      /^URL user name must not contain ":"/,
    )
  })
})

describe('the auth header — one rule for the constructor and fetchMetadataXml', () => {
  it.each(['Basic abc\r\nX-Leak: 1', 'Basic abc\n', 'Basic \u0000'])(
    'the constructor refuses a header with a control character, quoting none of it — %j',
    (header) => {
      const e = caught(
        () =>
          new ODataV3Client({
            metadataIndex: TEST_INDEX,
            baseUrl,
            auth: { scheme: 'basic', header },
            serverTimezone: 'Europe/Moscow',
          }),
      )
      expect(e.argument).toBe('opts.auth')
      expect(e.message).toMatch(/control character/)
      expect(e.message).not.toContain('abc')
    },
  )

  it('takes a header with a tab, a space and bytes past 0x7f', () => {
    expect(
      () =>
        new ODataV3Client({
          metadataIndex: TEST_INDEX,
          baseUrl,
          auth: { scheme: 'basic', header: 'Basic\tabc é' },
          serverTimezone: 'Europe/Moscow',
        }),
    ).not.toThrow()
  })

  it('BasicAuth refuses no credentials at all as an InvalidArgumentError, not a TypeError', () => {
    expect(caught(() => BasicAuth(null as never)).argument).toBe('creds')
  })
})
