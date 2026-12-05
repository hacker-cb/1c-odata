import { BasicAuth, connectionAuth, InvalidArgumentError, validateConnection } from '@1c-odata/client'
import { assertConnection } from '@1c-odata/client/internal'
import { describe, expect, it } from 'vitest'

describe('validateConnection', () => {
  const VALID = {
    baseUrl: 'https://example.com/odata/standard.odata/',
    auth: { username: 'u', password: 'p' },
    serverTimezone: 'Europe/Moscow',
  }

  it('passes for a valid connection', () => {
    expect(() => validateConnection(VALID)).not.toThrow()
  })

  it('throws when input is not an object', () => {
    for (const bad of [null, undefined, 'string', 42, true]) {
      expect(() => validateConnection(bad)).toThrow(InvalidArgumentError)
      expect(() => validateConnection(bad)).toThrow(/Connection must be an object/)
    }
  })

  it('throws on missing baseUrl', () => {
    expect(() => validateConnection({ ...VALID, baseUrl: '' })).toThrow(/baseUrl is required/)
  })

  it('throws on non-URL baseUrl without leaking the value into the message', () => {
    const e = expectThrow(() => validateConnection({ ...VALID, baseUrl: 'not a url' }))
    expect(e.message).not.toContain('not a url')
    expect(e.argument).toBe('baseUrl')
  })

  it('throws when baseUrl contains userinfo', () => {
    const e = expectThrow(() =>
      validateConnection({ ...VALID, baseUrl: 'https://leaked-user:leaked-pass@example.com/' }),
    )
    expect(e.message).toContain('must NOT contain credentials')
    expect(e.message).not.toContain('leaked-user')
    expect(e.message).not.toContain('leaked-pass')
  })

  // #309: request paths are appended to the root, so a query would come before them.
  it.each([
    'https://example.com/odata/standard.odata?x=1',
    'https://example.com/odata/standard.odata/?token=leaked-token',
    'https://example.com/odata/standard.odata?',
    'https://example.com/odata/standard.odata#frag',
    'https://example.com/odata/standard.odata#',
  ])('throws when baseUrl carries a query string or fragment — %s', (baseUrl) => {
    const e = expectThrow(() => validateConnection({ ...VALID, baseUrl }))
    expect(e.argument).toBe('baseUrl')
    expect(e.message).toMatch(/must not contain a query string \(\?…\) or a fragment \(#…\)/)
    expect(e.message).not.toContain('leaked-token')
    expect(e.received).toBeUndefined()
  })

  // #320: a root used as written — whitespace at an end, or a scheme 1С does not serve, fails here, not at the first request.
  it.each([
    ['https://example.com/odata/standard.odata ', /must not begin or end with whitespace/],
    [' https://example.com/odata/standard.odata', /must not begin or end with whitespace/],
    ['ftp://example.com/odata/standard.odata', /must be an http: or https: URL/],
    ['file:///odata/standard.odata', /must be an http: or https: URL/],
  ])('throws on baseUrl %j', (baseUrl, message) => {
    const e = expectThrow(() => validateConnection({ ...VALID, baseUrl }))
    expect(e.argument).toBe('baseUrl')
    expect(e.message).toMatch(message)
    expect(e.message).not.toContain('example.com')
  })

  it('throws on missing auth', () => {
    const { auth, ...rest } = VALID
    expect(() => validateConnection(rest)).toThrow(/auth is required/)
  })

  it('throws on empty auth.username', () => {
    expect(() => validateConnection({ ...VALID, auth: { username: '', password: 'p' } })).toThrow(
      /auth\.username must be a non-empty string/,
    )
  })

  it('throws on empty auth.password', () => {
    expect(() => validateConnection({ ...VALID, auth: { username: 'u', password: '' } })).toThrow(
      /auth\.password must be a non-empty string/,
    )
  })

  it('throws on missing serverTimezone', () => {
    const { serverTimezone, ...rest } = VALID
    const e = expectThrow(() => validateConnection(rest))
    expect(e.message).toContain('serverTimezone is required')
    expect(e.argument).toBe('serverTimezone')
  })

  it('throws on invalid IANA serverTimezone', () => {
    const e = expectThrow(() => validateConnection({ ...VALID, serverTimezone: 'FooBar/Baz' }))
    expect(e.message).toContain('not a valid IANA timezone')
    expect(e.received).toBe('FooBar/Baz')
  })

  it('accepts Asian timezones', () => {
    expect(() => validateConnection({ ...VALID, serverTimezone: 'Asia/Yekaterinburg' })).not.toThrow()
  })

  it('accepts optional shape field', () => {
    expect(() => validateConnection({ ...VALID, shape: { int64Mode: 'bigint', decimalMode: 'string' } })).not.toThrow()
  })

  // #345: an offset ignores daylight saving — a DST zone set by its offset reads summer DateTimes an hour off.
  it.each(['+03:00', '+0300', '-05', '+00:00', '-05:00'])('refuses the fixed offset %j as serverTimezone', (tz) => {
    const e = expectThrow(() => validateConnection({ ...VALID, serverTimezone: tz }))
    expect(e.argument).toBe('serverTimezone')
    expect(e.received).toBe(tz)
    expect(e.message).toMatch(/is a fixed UTC offset, not an IANA timezone/)
    expect(e.message).toContain('Etc/GMT-3')
  })

  it.each(['Etc/GMT-3', 'Etc/GMT+5', 'UTC', 'GMT', 'Etc/UTC', 'EST', 'Europe/Kiev'])(
    'accepts the IANA name %j, fixed-offset Etc zones included',
    (tz) => {
      expect(() => validateConnection({ ...VALID, serverTimezone: tz })).not.toThrow()
    },
  )

  // #345: Basic auth sends user:password; the server splits at the first ':' (RFC 7617).
  it('refuses a ":" in auth.username without echoing the name', () => {
    const e = expectThrow(() => validateConnection({ ...VALID, auth: { username: 'dom:leaked-user', password: 'p' } }))
    expect(e.argument).toBe('auth.username')
    expect(e.message).toMatch(/must not contain ":"/)
    expect(e.message).not.toContain('leaked-user')
    expect(e.received).toBeUndefined()
  })

  it('takes a ":" in auth.password', () => {
    expect(() => validateConnection({ ...VALID, auth: { username: 'u', password: 'a:b' } })).not.toThrow()
  })

  // #345: a typo in shape left Int64 a string with no error, and the index built with it was refused on load.
  it.each([
    [{ int64Mode: 'BigInt' }, 'shape.int64Mode', 'BigInt'],
    [{ int64Mode: null }, 'shape.int64Mode', null],
    [{ decimalMode: 'Number' }, 'shape.decimalMode', 'Number'],
    [{ decimalMode: 1 }, 'shape.decimalMode', 1],
    // 0.14 removed it: refused whatever its value, never ignored.
    [{ dateMode: 'date' }, 'shape.dateMode', 'date'],
    [{ dateMode: 'string' }, 'shape.dateMode', 'string'],
  ])('refuses shape %j', (shape, argument, received) => {
    const e = expectThrow(() => validateConnection({ ...VALID, shape }))
    expect(e.argument).toBe(argument)
    expect(e.received).toBe(received)
  })

  it.each(['bigint', ['bigint'], 42])('refuses a shape that is no object — %j', (shape) => {
    const e = expectThrow(() => validateConnection({ ...VALID, shape }))
    expect(e.argument).toBe('shape')
    expect(e.message).toMatch(/Connection\.shape must be an object/)
  })

  it('accepts an empty shape, a null one (no shape) and one with unknown keys, as parseMetadataIndex does', () => {
    expect(() => validateConnection({ ...VALID, shape: {} })).not.toThrow()
    expect(() => validateConnection({ ...VALID, shape: null })).not.toThrow()
    expect(() => validateConnection({ ...VALID, shape: Object.create(null) })).not.toThrow()
    // A class instance typed as DataShape is one.
    class BigintShape {
      readonly int64Mode = 'bigint' as const
    }
    expect(() => validateConnection({ ...VALID, shape: new BigintShape() })).not.toThrow()
    expect(() => validateConnection({ ...VALID, shape: { int64Mode: 'string', other: 1 } })).not.toThrow()
  })
})

describe('connectionAuth', () => {
  it('returns AuthOptions with proper Basic header', () => {
    const auth = connectionAuth({ auth: { username: 'admin', password: 'secret' } })
    // Basic base64('admin:secret') = 'YWRtaW46c2VjcmV0'
    expect(auth.header).toBe('Basic YWRtaW46c2VjcmV0')
  })

  it('does not mutate the input', () => {
    const input = { auth: { username: 'u', password: 'p' } }
    const before = JSON.stringify(input)
    connectionAuth(input)
    expect(JSON.stringify(input)).toBe(before)
  })

  it('produces the same header that BasicAuth does directly', () => {
    const viaHelper = connectionAuth({ auth: { username: 'u', password: 'p' } })
    const viaDirect = BasicAuth({ username: 'u', password: 'p' })
    expect(viaHelper.header).toBe(viaDirect.header)
  })
})

function expectThrow(fn: () => void): InvalidArgumentError {
  try {
    fn()
    throw new Error('expected throw')
  } catch (e) {
    if (e instanceof InvalidArgumentError) return e
    throw e
  }
}

// #333: validateConnection's rules, an empty password optional — what fetchMetadataIndex checks before the download.
describe('assertConnection', () => {
  const VALID = {
    baseUrl: 'https://example.com/odata/standard.odata/',
    auth: { username: 'u', password: 'p' },
    serverTimezone: 'Europe/Moscow',
  }

  it('allowEmptyPassword takes a user with an empty password; without it, refused as validateConnection refuses it', () => {
    const empty = { ...VALID, auth: { username: 'Admin', password: '' } }
    expect(() => assertConnection(empty, { allowEmptyPassword: true, checkTimezone: true })).not.toThrow()
    const e = expectThrow(() => assertConnection(empty, { allowEmptyPassword: false, checkTimezone: true }))
    expect(e.argument).toBe('auth.password')
    expect(e.message).toBe('Connection.auth.password must be a non-empty string')
  })

  it.each([
    [{ ...VALID, auth: { username: 'u' } }, 'auth.password'],
    [{ ...VALID, auth: { username: 'u', password: 42 } }, 'auth.password'],
    [{ ...VALID, auth: undefined }, 'auth'],
    [{ ...VALID, auth: { username: '', password: '' } }, 'auth.username'],
    [{ ...VALID, baseUrl: 'https://u:p@example.com/odata/' }, 'baseUrl'],
    [{ ...VALID, serverTimezone: undefined }, 'serverTimezone'],
    [{ ...VALID, serverTimezone: 'Mars/Phobos' }, 'serverTimezone'],
    [{ ...VALID, serverTimezone: '+03:00' }, 'serverTimezone'],
    [{ ...VALID, auth: { username: 'a:b', password: '' } }, 'auth.username'],
    [{ ...VALID, shape: { int64Mode: 'BigInt' } }, 'shape.int64Mode'],
  ])('allowEmptyPassword still refuses %j → %s', (bad, argument) => {
    const e = expectThrow(() => assertConnection(bad, { allowEmptyPassword: true, checkTimezone: true }))
    expect(e.argument).toBe(argument)
  })

  it('names a non-string password under allowEmptyPassword', () => {
    const e = expectThrow(() =>
      assertConnection(
        { ...VALID, auth: { username: 'u', password: null } },
        { allowEmptyPassword: true, checkTimezone: true },
      ),
    )
    expect(e.message).toBe(
      'Connection.auth.password must be a string — an empty one for a user of 1С without a password',
    )
  })

  it('without checkTimezone does not look at serverTimezone', () => {
    for (const serverTimezone of [undefined, '', 'Mars/Phobos']) {
      expect(() =>
        assertConnection({ ...VALID, serverTimezone }, { allowEmptyPassword: true, checkTimezone: false }),
      ).not.toThrow()
    }
  })

  // #345: the shape is checked whatever checkTimezone says.
  it('without checkTimezone still checks shape', () => {
    const e = expectThrow(() =>
      assertConnection(
        { ...VALID, serverTimezone: undefined, shape: { dateMode: 'Date' } },
        { allowEmptyPassword: true, checkTimezone: false },
      ),
    )
    expect(e.argument).toBe('shape.dateMode')
  })

  it('refuses a non-object', () => {
    for (const bad of [null, undefined, 'x']) {
      expect(() => assertConnection(bad, { allowEmptyPassword: true, checkTimezone: true })).toThrow(
        /^Connection must be an object$/,
      )
    }
  })

  it('checks in validateConnection’s order — the password before the timezone', () => {
    const bad = { ...VALID, auth: { username: 'u', password: '' }, serverTimezone: 'Mars/Phobos' }
    expect(expectThrow(() => validateConnection(bad)).argument).toBe('auth.password')
    expect(expectThrow(() => assertConnection(bad, { allowEmptyPassword: true, checkTimezone: true })).argument).toBe(
      'serverTimezone',
    )
  })
})
