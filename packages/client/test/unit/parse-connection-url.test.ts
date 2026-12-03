import { describe, expect, it } from 'vitest'
import { parseConnectionUrl } from '../../src/connection.js'
import { InvalidArgumentError } from '../../src/errors.js'

describe('parseConnectionUrl', () => {
  it('splits user:pwd@host into baseUrl + auth', () => {
    const r = parseConnectionUrl('http://u:p@example.test/odata')
    expect(r.baseUrl).toBe('http://example.test/odata')
    expect(r.auth).toEqual({ username: 'u', password: 'p' })
  })

  it('preserves port in baseUrl host', () => {
    const r = parseConnectionUrl('http://u:p@host.example:8080/path')
    expect(r.baseUrl).toBe('http://host.example:8080/path')
  })

  // #309: request paths are appended to the root, so a query would come before them.
  it.each(['http://u:p@host/odata?$format=json', 'http://u:p@host/odata/?x=1', 'http://u:p@host/odata?'])(
    'refuses a query string — %s',
    (url) => {
      const e = expectThrow(() => parseConnectionUrl(url))
      expect(e.argument).toBe('url')
      expect(e.received).toBeUndefined()
      expect(e.message).toMatch(/query string/)
    },
  )

  it('strips trailing slash from pathname', () => {
    const r = parseConnectionUrl('http://u:p@host/odata/')
    expect(r.baseUrl).toBe('http://host/odata')
  })

  it('strips multiple trailing slashes', () => {
    const r = parseConnectionUrl('http://u:p@host/odata///')
    expect(r.baseUrl).toBe('http://host/odata')
  })

  it.each(['http://u:p@host/odata#frag', 'http://u:p@host/odata#'])('refuses a fragment — %s', (url) => {
    const e = expectThrow(() => parseConnectionUrl(url))
    expect(e.argument).toBe('url')
    expect(e.message).toMatch(/fragment/)
  })

  it('the query/fragment error leaks no part of the URL and has no cause', () => {
    const e = expectThrow(() =>
      parseConnectionUrl('http://leaked-user:leaked-pass@leaked-host/odata?token=leaked-token'),
    )
    for (const part of ['leaked-user', 'leaked-pass', 'leaked-host', 'leaked-token']) {
      expect(e.message).not.toContain(part)
    }
    expect(e.cause).toBeUndefined()
    expect(e.received).toBeUndefined()
  })

  it('credentials that are not valid percent-encoding are an InvalidArgumentError, not a URIError', () => {
    const e = expectThrow(() => parseConnectionUrl('http://u:leaked%zz@host/odata'))
    expect(e.argument).toBe('url')
    expect(e.message).toMatch(/percent-encoded UTF-8/)
    expect(e.message).not.toContain('leaked')
    expect(e.cause).toBeUndefined()
  })

  it('a malformed URL error names the percent-encoding of reserved characters', () => {
    // An invalid port, so the URL parser fails with no ? or # in play.
    const e = expectThrow(() => parseConnectionUrl('http://u:leaked@host:99999/odata'))
    expect(e.argument).toBe('url')
    expect(e.message).toMatch(/^Invalid URL/)
    expect(e.message).toMatch(/%3F/)
    expect(e.message).not.toContain('leaked')
  })

  it('a ? or # percent-encoded in the credentials is no query or fragment', () => {
    const r = parseConnectionUrl('http://u:p%3Fa%23b@host/odata')
    expect(r.auth.password).toBe('p?a#b')
    expect(r.baseUrl).toBe('http://host/odata')
  })

  it('decodes percent-encoded credentials', () => {
    const r = parseConnectionUrl('http://u:p%40ss%21@host/x')
    expect(r.auth.password).toBe('p@ss!')
  })

  it('decodes percent-encoded username', () => {
    const r = parseConnectionUrl('http://%D0%BF%D0%B0%D0%B2%D0%B5%D0%BB:p@host/x')
    expect(r.auth.username).toBe('павел')
  })

  it('throws when URL has no userinfo', () => {
    expect(() => parseConnectionUrl('http://host/odata')).toThrow(/credentials in user:password@host/)
  })

  it('throws when URL has only username (no password)', () => {
    expect(() => parseConnectionUrl('http://u@host/x')).toThrow(/credentials in user:password@host/)
  })

  it('throws InvalidArgumentError on malformed URL', () => {
    expect(() => parseConnectionUrl('not a url')).toThrow(InvalidArgumentError)
  })

  it('error message does not leak URL contents', () => {
    let caught: unknown
    try {
      parseConnectionUrl('http://leaked-secret@example/x')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(Error)
    const msg = (caught as Error).message
    expect(msg).not.toContain('leaked-secret')
    expect(msg).not.toContain('example')
  })

  it('error message does not leak URL contents (malformed input)', () => {
    let caught: unknown
    try {
      parseConnectionUrl('http://[leaked-secret-host')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(InvalidArgumentError)
    const msg = (caught as Error).message
    expect(msg).not.toContain('leaked-secret-host')
  })

  it('handles https scheme', () => {
    const r = parseConnectionUrl('https://u:p@host/x')
    expect(r.baseUrl).toBe('https://host/x')
  })
})

function expectThrow(fn: () => void): InvalidArgumentError {
  try {
    fn()
  } catch (e) {
    if (e instanceof InvalidArgumentError) return e
    throw e
  }
  throw new Error('expected InvalidArgumentError')
}
