import { BasicAuth, InvalidArgumentError, normalizeBaseUrl, ODataV3Client } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { assertBareBaseUrl } from '../../src/connection.js'

// #309: every request path (`/$metadata`, `/<EntitySet>`, `/$count`) is appended to
// the service root as a string, so a query or fragment there would come before it.
const auth = BasicAuth({ username: 'u', password: 'p' })
const serverTimezone = 'Europe/Moscow'

function caught(fn: () => unknown): InvalidArgumentError {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(InvalidArgumentError)
    return e as InvalidArgumentError
  }
  throw new Error('expected InvalidArgumentError')
}

describe('assertBareBaseUrl', () => {
  it.each(['http://h/odata/standard.odata', 'http://h:8080/base/odata/standard.odata/', 'https://h/x%3Fy'])(
    'accepts %s',
    (url) => {
      expect(() => assertBareBaseUrl(url, 'baseUrl')).not.toThrow()
    },
  )

  it.each(['http://h/odata?x=1', 'http://h/odata/?x=1', 'http://h/odata?', 'http://h/odata#f', 'http://h/odata#'])(
    'refuses %s, naming the argument and echoing nothing of the URL',
    (url) => {
      const e = caught(() => assertBareBaseUrl(url, 'opts.baseUrl'))
      expect(e.argument).toBe('opts.baseUrl')
      expect(e.received).toBeUndefined()
      expect(e.message).toMatch(/^opts\.baseUrl must not contain a query string/)
      expect(e.message).not.toContain('http://h')
    },
  )
})

describe('ODataV3Client constructor', () => {
  it.each(['http://h/odata/standard.odata?x=1', 'http://h/odata/standard.odata#f'])('refuses baseUrl %s', (baseUrl) => {
    const e = caught(() => new ODataV3Client({ baseUrl, auth, serverTimezone }))
    expect(e.argument).toBe('opts.baseUrl')
  })

  it('accepts a bare service root, a trailing slash included', () => {
    expect(new ODataV3Client({ baseUrl: 'http://h/odata/standard.odata/', auth, serverTimezone }).baseUrl).toBe(
      'http://h/odata/standard.odata',
    )
  })
})

describe('normalizeBaseUrl stays a pure trim', () => {
  it('neither checks nor throws on a query', () => {
    expect(normalizeBaseUrl('http://h/odata/?x=1')).toBe('http://h/odata/?x=1')
  })
})
