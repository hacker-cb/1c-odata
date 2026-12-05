import { BasicAuth, InvalidArgumentError, normalizeBaseUrl, ODataV3Client, parseConnectionUrl } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { assertServiceRoot } from '../../src/connection.js'
import { TEST_INDEX } from '../fixtures/schema.js'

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

describe('assertServiceRoot', () => {
  it.each(['http://h/odata/standard.odata', 'http://h:8080/base/odata/standard.odata/', 'https://h/x%3Fy'])(
    'accepts %s',
    (url) => {
      expect(() => assertServiceRoot(url, 'baseUrl')).not.toThrow()
    },
  )

  it.each(['http://h/odata?x=1', 'http://h/odata/?x=1', 'http://h/odata?', 'http://h/odata#f', 'http://h/odata#'])(
    'refuses %s, naming the argument and echoing nothing of the URL',
    (url) => {
      const e = caught(() => assertServiceRoot(url, 'opts.baseUrl'))
      expect(e.argument).toBe('opts.baseUrl')
      expect(e.received).toBeUndefined()
      expect(e.message).toMatch(/^opts\.baseUrl must not contain a query string/)
      expect(e.message).not.toContain('http://h')
    },
  )
})

// #320: the rest of what cannot be a service root, refused before anything is sent.
describe('assertServiceRoot — not a service root (#320)', () => {
  it.each([undefined, null, 42, {}])('refuses %j, naming the argument and what it got', (url) => {
    const e = caught(() => assertServiceRoot(url, 'baseUrl'))
    expect(e.argument).toBe('baseUrl')
    expect(e.message).toMatch(/^baseUrl is required/)
    expect(e.received).toBe(url)
  })

  it('refuses an empty string, keeping it as received', () => {
    const e = caught(() => assertServiceRoot('', 'baseUrl'))
    expect(e.message).toMatch(/^baseUrl is required/)
    expect(e.received).toBe('')
  })

  it.each([
    'http://h/odata/standard.odata ',
    ' http://h/odata/standard.odata',
    'http://h/odata/standard.odata\n',
    '\thttp://h/odata/standard.odata',
    'http://h/odata/standard.odata\u0000',
    '\u001fhttp://h/odata/standard.odata',
    'http://h/odata/standard.odata\u00a0',
    '\ufeffhttp://h/odata/standard.odata',
    'http://h/odata/standard.odata\u007f',
    'http://h/odata/standard.odata\u0085',
  ])('refuses whitespace at an end: %j', (url) => {
    const e = caught(() => assertServiceRoot(url, 'opts.baseUrl'))
    expect(e.argument).toBe('opts.baseUrl')
    expect(e.message).toMatch(/^opts\.baseUrl must not begin or end with whitespace/)
    expect(e.message).not.toContain('http://h')
  })

  it("allows what the URL parser drops under edgeWhitespace: 'allow', and still checks the rest", () => {
    expect(() => assertServiceRoot(' http://h/odata\n', 'url', { edgeWhitespace: 'allow' })).not.toThrow()
    expect(() => assertServiceRoot('\u0000http://h/odata\u001f', 'url', { edgeWhitespace: 'allow' })).not.toThrow()
    // A no-break space or a BOM the parser keeps, percent-encoded into the path: refused either way.
    for (const url of ['http://h/odata\u00a0', 'http://h/odata \u00a0', '\ufeffhttp://h/odata']) {
      expect(caught(() => assertServiceRoot(url, 'url', { edgeWhitespace: 'allow' })).message).toMatch(/whitespace/)
    }
    expect(caught(() => assertServiceRoot(' ftp://h/odata', 'url', { edgeWhitespace: 'allow' })).argument).toBe('url')
  })

  it.each(['ftp://h/odata/standard.odata', 'file:///odata/standard.odata', 'mailto:u@h', 'data:text/plain,x'])(
    'refuses a scheme other than http(s): %s',
    (url) => {
      const e = caught(() => assertServiceRoot(url, 'baseUrl'))
      expect(e.message).toMatch(/^baseUrl must be an http: or https: URL/)
      expect(e.message).not.toContain('odata')
    },
  )

  it('refuses what is no URL, echoing nothing of it', () => {
    const e = caught(() => assertServiceRoot('h/odata/standard.odata', 'baseUrl', { hint: '. HINT' }))
    expect(e.message).toBe('baseUrl is not a valid URL. HINT')
    expect(e.received).toBeUndefined()
  })

  it.each(['HTTP://h/odata', 'https://h/odata'])('accepts %s', (url) => {
    expect(() => assertServiceRoot(url, 'baseUrl')).not.toThrow()
  })
})

describe('ODataV3Client constructor', () => {
  it.each(['http://h/odata/standard.odata?x=1', 'http://h/odata/standard.odata#f'])('refuses baseUrl %s', (baseUrl) => {
    const e = caught(() => new ODataV3Client({ metadataIndex: TEST_INDEX, baseUrl, auth, serverTimezone }))
    expect(e.argument).toBe('opts.baseUrl')
  })

  it.each([
    [undefined, /^opts\.baseUrl is required/],
    ['http://h/odata/standard.odata ', /whitespace/],
    ['ftp://h/odata/standard.odata', /http: or https:/],
    ['h/odata/standard.odata', /not a valid URL/],
  ])('refuses baseUrl %j at construction (#320)', (baseUrl, message) => {
    const e = caught(
      () => new ODataV3Client({ metadataIndex: TEST_INDEX, baseUrl: baseUrl as string, auth, serverTimezone }),
    )
    expect(e.argument).toBe('opts.baseUrl')
    expect(e.message).toMatch(message)
  })

  it('accepts a bare service root, a trailing slash included', () => {
    expect(
      new ODataV3Client({ metadataIndex: TEST_INDEX, baseUrl: 'http://h/odata/standard.odata/', auth, serverTimezone })
        .baseUrl,
    ).toBe('http://h/odata/standard.odata')
  })
})

describe('parseConnectionUrl and the service root (#320)', () => {
  it('drops whitespace at the ends, as the URL parser does — a URL read with its trailing newline', () => {
    expect(parseConnectionUrl(' http://u:p@h/odata/standard.odata/\n')).toEqual({
      baseUrl: 'http://h/odata/standard.odata',
      auth: { username: 'u', password: 'p' },
    })
  })

  it.each(['ftp://u:p@h/odata/standard.odata', 'ws://u:p@h/odata'])('refuses %s', (url) => {
    const e = caught(() => parseConnectionUrl(url))
    expect(e.argument).toBe('url')
    expect(e.message).toMatch(/^url must be an http: or https: URL/)
    expect(e.message).not.toContain('p@h')
  })
})

describe('normalizeBaseUrl stays a pure trim', () => {
  it('neither checks nor throws on a query', () => {
    expect(normalizeBaseUrl('http://h/odata/?x=1')).toBe('http://h/odata/?x=1')
  })
})
