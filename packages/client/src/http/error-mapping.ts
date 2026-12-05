import {
  BusinessError,
  ConcurrencyError,
  HTTPError,
  type ODataError,
  type ODataErrorBody,
  PermissionError,
  type RequestContext,
} from '../errors.js'
import { noScrub, type Scrub } from './secrets.js'

/**
 * Map an HTTP error response to a typed `ODataError` subclass.
 * Decision tree (when a JSON/XML OData envelope is present):
 *   500 + odata.code "-1"       → BusinessError
 *   401                         → PermissionError (regardless of code; "20" is typical)
 *   412                         → ConcurrencyError
 *   400/404/405/406/411/501/etc → HTTPError (generic)
 * When the body is NOT a recognizable OData envelope (HTML/XHTML/proxy error
 * page, wrong path, over-long URL, a balancer's own JSON such as
 * `{"message":"Service Unavailable"}` or `application/problem+json`, a JSON
 * body that does not parse) → HTTPError with `errorFormat: 'none'`, the real
 * status preserved, no category subclass, and a truncated `rawBody` snippet;
 * IIS's own `400 Invalid URL` page gets a message naming its per-segment
 * length limit. An error response never becomes a `ParseError`: its status is
 * what the caller (and retry, #307) acts on — a `ParseError` stays for a
 * malformed body where data was expected.
 *
 * `scrub` keeps the request's credentials out of what the error carries
 * (`http/secrets.ts`): the body is parsed and classified as it came — a
 * password that is also a word of the envelope (`error`, `message`) must not
 * break it — and what the error then shows is scrubbed: `statusText`, the
 * `content-type` it quotes, the envelope's code and message (decoded, where XML
 * entities or JSON escapes had spelled a credential otherwise), the body's
 * preview and `rawBody`; a JSON parser's error kept as the cause quotes nothing
 * of a body that carried credentials.
 *
 * @internal — wired into `http/transport.ts`; not part of the public surface.
 * Consumers should catch the typed error thrown by `request()` / `requestStream()`
 * instead of calling this directly.
 */
export async function mapResponseToError(
  status: number,
  rawStatusText: string,
  headers: Record<string, string>,
  body: string,
  request: RequestContext,
  scrub: Scrub = noScrub,
): Promise<ODataError> {
  const statusText = scrub(rawStatusText)
  const ct = headers['content-type'] ?? ''
  const none = (cause?: unknown): HTTPError => noEnvelopeError(status, statusText, ct, body, request, scrub, cause)
  // The media type alone — its parameters never decide the body's format —
  // compared case-insensitively (RFC 9110 §8.3.1).
  const mediaType = (ct.split(';')[0] ?? '').trim().toLowerCase()
  let parsed: ODataErrorBody
  let format: 'json' | 'xml'

  if (mediaType.includes('json')) {
    let obj: unknown
    try {
      obj = JSON.parse(body)
    } catch (e) {
      // Not even JSON, whatever the content-type says: no envelope. The
      // parser's error stays as the cause.
      return none(e)
    }
    // `null`, a number, a string, an array, an object without `odata.error`
    // (a balancer's `{"message":…}`, `application/problem+json`): valid JSON,
    // but no envelope.
    const err =
      typeof obj === 'object' && obj !== null && !Array.isArray(obj)
        ? (obj as { 'odata.error'?: unknown })['odata.error']
        : undefined
    if (err === undefined || err === null) return none()
    // Tolerate envelope-shape drift: a present-but-odd `odata.error` still yields
    // a usable HTTPError with the envelope's code and message.
    parsed = jsonErrorBody(err)
    format = 'json'
  } else if (mediaType.includes('xml')) {
    // Only a real `<m:error>` envelope counts as XML. An XHTML/proxy error page
    // served with an `xml` content-type — even one with a `<code>` element in
    // its markup — is treated as no-envelope (same as HTML) rather than a
    // fabricated category error.
    const xmlBody = parseXmlError(body)
    if (!xmlBody) return none()
    parsed = xmlBody
    format = 'xml'
  } else {
    return none()
  }

  // Status-based dispatch (a real OData envelope is present) — on the code as
  // 1С sent it; what the error carries is scrubbed.
  const shown = scrubBody(parsed, scrub)
  const message = `HTTP ${status} ${statusText}: ${shown.message}`
  const opts = { status, statusText, code: shown.code, errorFormat: format, odata: shown, request }
  if (status === 500 && parsed.code === '-1') return new BusinessError(message, opts)
  if (status === 401) return new PermissionError(message, opts)
  if (status === 412) return new ConcurrencyError(message, opts)
  return new HTTPError(message, opts)
}

/**
 * The JSON parser's error kept as the cause, without the credentials of a body
 * that carried them: V8 quotes the text it failed on — cut short, so a
 * credential may stand there only in part, which no scrub would find. Such a
 * cause is replaced by a `SyntaxError` quoting nothing. Anything else as it is.
 */
function scrubbedCause(cause: unknown, bodyHadCredentials: boolean): unknown {
  if (!(cause instanceof SyntaxError) || !bodyHadCredentials) return cause
  return new SyntaxError('The error body is not valid JSON (its text is left out: it carried the credentials)')
}

/** An envelope's code and message with the request's credentials scrubbed. */
function scrubBody(body: ODataErrorBody, scrub: Scrub): ODataErrorBody {
  return { code: scrub(body.code), message: scrub(body.message) }
}

/**
 * Build the `errorFormat: 'none'` HTTPError for a non-2xx whose body is not a
 * recognizable OData envelope (HTML/XHTML/proxy page or JSON, wrong path,
 * over-long URL). The real status survives; a short preview goes inline in the
 * message and the full truncated body travels in `rawBody`.
 *
 * The page is recognized on the response as it came (`ct`, `body`); what the
 * error shows of them is scrubbed whole first, so no truncation cuts a
 * credential in two. `statusText` arrives scrubbed.
 */
function noEnvelopeError(
  status: number,
  statusText: string,
  rawCt: string,
  rawBody: string,
  request: RequestContext,
  scrub: Scrub,
  parseError?: unknown,
): HTTPError {
  const body = scrub(rawBody)
  const ct = scrub(rawCt)
  const cause = scrubbedCause(parseError, body !== rawBody)
  const snippet = truncateRaw(body, 512)
  const message = iisInvalidUrlMessage(status, statusText, rawCt, rawBody, request.url) ?? genericMessage()
  function genericMessage(): string {
    const preview = truncateRaw(body, 160)
    // A 5xx without 1С's envelope usually comes from what stands in front of
    // the base — a balancer, a proxy, the web server — rather than a wrong URL.
    const hint =
      status >= 500
        ? 'Usually a balancer, a proxy or the web server in front of 1С answered instead — ' +
          'the base may be unavailable or overloaded; a wrong path or method can produce it too.'
        : 'Check the request URL — a wrong entity-set path, a missing base, or an ' +
          'over-long URL (1С rejects requests past its URL-length limit) typically ' +
          'produces this instead of a JSON odata.error envelope.'
    return (
      `HTTP ${status} ${statusText}: server returned no OData error envelope ` +
      `(content-type "${ct || 'none'}"). ${hint}${preview ? ` Body starts: ${preview}` : ''}`
    )
  }
  return new HTTPError(message, {
    status,
    statusText,
    errorFormat: 'none',
    request,
    ...(snippet ? { rawBody: snippet } : {}),
    ...(cause !== undefined ? { cause } : {}),
  })
}

/**
 * IIS (http.sys) caps each URL path segment at 260 characters by default
 * (`UrlSegmentMaxLength`; a server may configure another value), counted on
 * the DECODED path — an encoded `%2F` splits segments too (measured on a 1С
 * base behind IIS).
 */
const IIS_URL_SEGMENT_MAX = 260

/** http.sys's own error page for a URL it refuses — its title line and its body sentence. */
const IIS_INVALID_URL_PAGE = /Bad Request - Invalid URL|The request URL is invalid/i

/**
 * The message for http.sys's own `400 Bad Request — Invalid URL` HTML page, or
 * `null` when the response is not that page. The usual trigger against 1С is a
 * register virtual table called with its parameters in the path —
 * `…/Turnovers(StartPeriod=…,AccountCondition='…')` puts them all in ONE
 * segment, so a condition of about two GUIDs already passes the default cap —
 * while `client.register(…)` (MCP: `register_query`) sends them in the query
 * string, which has no such limit.
 */
function iisInvalidUrlMessage(
  status: number,
  statusText: string,
  ct: string,
  body: string,
  url: string,
): string | null {
  // The media type alone: a JSON body whose content-type parameter mentions html is no IIS page.
  const mediaType = (ct.split(';')[0] ?? '').trim().toLowerCase()
  if (status !== 400 || !mediaType.includes('html') || !IIS_INVALID_URL_PAGE.test(body)) return null
  const head = `HTTP ${status} ${statusText}: IIS rejected the request URL as invalid ("Invalid URL")`
  const longest = longestPathSegment(url)
  if (longest > IIS_URL_SEGMENT_MAX) {
    return (
      `${head} — a path segment is ${longest} characters, over IIS's default ${IIS_URL_SEGMENT_MAX}-character ` +
      'limit per segment (http.sys UrlSegmentMaxLength). Register virtual-table parameters written in the ' +
      "path — …/Turnovers(StartPeriod=…,AccountCondition='…') — all sit in one segment: call the table through " +
      'client.register(…) (in the MCP server: register_query), which passes them in the query string with no ' +
      'such limit, or split the condition into calls over disjoint subsets (e.g. one account each).'
    )
  }
  return (
    `${head} — check the path for characters or lengths the web server refuses ` +
    `(IIS caps each path segment at ${IIS_URL_SEGMENT_MAX} characters by default).`
  )
}

/**
 * Length of the longest segment of a URL's path, measured as IIS does: on the
 * decoded text, an encoded `/` splitting too. In a segment whose escapes do not
 * all decode, each run of escapes is decoded on its own. 0 when the URL does not parse.
 */
function longestPathSegment(url: string): number {
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return 0
  }
  let longest = 0
  for (const raw of path.split('/')) {
    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      // Decode each run of escapes on its own, so one bad escape leaves the rest
      // (multi-byte letters, an encoded `/`) read as IIS reads them.
      decoded = raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run)
        } catch {
          return '_'
        }
      })
    }
    for (const seg of decoded.split('/')) if (seg.length > longest) longest = seg.length
  }
  return longest
}

/**
 * The code and message of a JSON `odata.error` value, tolerating shape drift:
 * a code of another JSON type is its text, a bare-string `odata.error` is the
 * message itself, and an unrecognized message shape yields a generic one.
 * Never throws. Shared by the error mapping of a non-2xx and the parser, which
 * refuses such an envelope in a 2xx body (#301).
 *
 * @internal
 */
export function jsonErrorBody(err: unknown): ODataErrorBody {
  const { code, message } =
    typeof err === 'object' && err !== null ? (err as { code?: unknown; message?: unknown }) : {}
  return { code: safeText(code), message: extractODataMessage(typeof err === 'string' ? err : message) }
}

/** `String(v)` — `''` for an absent or `null` value, or where converting throws. */
function safeText(v: unknown): string {
  if (v === undefined || v === null) return ''
  try {
    return String(v)
  } catch {
    return ''
  }
}

/**
 * Pull the human message out of an `odata.error.message`, tolerating shape
 * drift: the 1С envelope nests it as `{ value }`, but some servers send a bare
 * string. Never throws — an unrecognized shape yields a generic fallback.
 */
function extractODataMessage(m: unknown): string {
  if (typeof m === 'string') return m
  if (typeof m === 'object' && m !== null && typeof (m as { value?: unknown }).value === 'string') {
    return (m as { value: string }).value
  }
  return 'Unknown OData error'
}

/** The namespace an OData V3 error envelope's elements live in. */
const ODATA_METADATA_NS = 'http://schemas.microsoft.com/ado/2007/08/dataservices/metadata'

/**
 * Parse the OData error envelope: a root `error` element in the OData
 * metadata namespace, its `code` and `message` read from its direct children
 * in that namespace. 1С sends it prefixed —
 * `<m:error xmlns:m="…/dataservices/metadata"><m:code>9</m:code><m:message>…</m:message></m:error>`
 * — and the unprefixed form under a default namespace is the same envelope.
 * Returns `null` for anything else — an XHTML/proxy error page, whatever
 * `<code>` or `<message>` its markup holds, or an envelope with neither field
 * — so the caller routes it through the no-envelope path instead of
 * fabricating a code.
 *
 * A small linear scanner, not a full XML parser (the client carries no
 * dependencies): it skips the prolog, reads attributes with their quoting,
 * resolves namespace prefixes by scope, skips comments and processing
 * instructions, takes CDATA as text and decodes the predefined and numeric
 * entities; a closing tag must match the element it closes, and an envelope
 * that never closes is none. Every step advances through the body, so no input costs more
 * than one pass over it.
 */
function parseXmlError(xml: string): ODataErrorBody | null {
  let i = skipXmlProlog(xml)
  if (i < 0 || xml[i] !== '<') return null
  const root = readStartTag(xml, i)
  if (root === null || root.selfClosing) return null
  const scopes = [namespaceDecls(root.attrs)]
  if (!isODataElement(root.name, scopes, 'error')) return null

  const found: { code?: string; message?: string } = {}
  let capture: { field: 'code' | 'message'; parts: string[] } | null = null
  const open: string[] = [] // names of the elements open inside the root
  let closed = false
  i = root.end
  while (i < xml.length) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) break
    // A field's value is its own text; text of elements nested in it is not.
    const ownText = capture !== null && open.length === 1
    if (ownText && lt > i) capture?.parts.push(decodeXmlText(xml.slice(i, lt)))
    if (xml.startsWith('<!--', lt) || xml.startsWith('<?', lt)) {
      const close = xml.startsWith('<!--', lt) ? '-->' : '?>'
      const e = xml.indexOf(close, lt + 2)
      if (e < 0) break
      i = e + close.length
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9)
      if (e < 0) break
      if (ownText) capture?.parts.push(xml.slice(lt + 9, e))
      i = e + 3
      continue
    }
    if (xml.startsWith('</', lt)) {
      const e = xml.indexOf('>', lt + 2)
      if (e < 0) break
      // A closing tag must close the innermost open element: anything else is not well-formed.
      if (xml.slice(lt + 2, e).trim() !== (open.at(-1) ?? root.name)) return null
      i = e + 1
      if (open.length === 0) {
        closed = true
        break
      }
      open.pop()
      scopes.pop()
      if (open.length === 0 && capture !== null) {
        found[capture.field] ??= capture.parts.join('')
        capture = null
      }
      continue
    }
    const tag = readStartTag(xml, lt)
    if (tag === null) return null
    i = tag.end
    if (tag.selfClosing && open.length > 0) continue
    scopes.push(namespaceDecls(tag.attrs))
    if (open.length === 0) {
      const field = isODataElement(tag.name, scopes, 'code')
        ? 'code'
        : isODataElement(tag.name, scopes, 'message')
          ? 'message'
          : undefined
      if (tag.selfClosing) {
        if (field !== undefined) found[field] ??= ''
        scopes.pop()
        continue
      }
      if (field !== undefined && found[field] === undefined) capture = { field, parts: [] }
    }
    open.push(tag.name)
  }
  // A truncated or unclosed envelope is not one, nor one with more after it
  // than whitespace, comments and processing instructions (a second root).
  if (!closed || !onlyMiscFrom(xml, i) || (found.code === undefined && found.message === undefined)) return null
  return { code: found.code?.trim() ?? '0', message: found.message ?? 'Unknown XML error' }
}

/** Whether everything from `i` on is whitespace, comments and processing instructions — what may follow a root. */
function onlyMiscFrom(xml: string, i: number): boolean {
  let j = i
  for (;;) {
    j = skipXmlSpace(xml, j)
    if (j >= xml.length) return true
    const close = xml.startsWith('<!--', j) ? '-->' : xml.startsWith('<?', j) ? '?>' : undefined
    if (close === undefined) return false
    const e = xml.indexOf(close, j + 2)
    if (e < 0) return false
    j = e + close.length
  }
}

/**
 * Index of the root element's `<`, past an optional BOM, the XML declaration,
 * comments, processing instructions, a doctype (internal subset included) and
 * whitespace; -1 where the prolog does not close.
 */
function skipXmlProlog(xml: string): number {
  let i = xml.charCodeAt(0) === 0xfeff ? 1 : 0
  for (;;) {
    i = skipXmlSpace(xml, i)
    if (xml.startsWith('<?', i) || xml.startsWith('<!--', i)) {
      const close = xml.startsWith('<?', i) ? '?>' : '-->'
      const e = xml.indexOf(close, i + 2)
      if (e < 0) return -1
      i = e + close.length
    } else if (xml.startsWith('<!DOCTYPE', i)) {
      i = skipDoctype(xml, i + 9)
      if (i < 0) return -1
    } else {
      return i
    }
  }
}

/** Index past a doctype's closing `>`, its quoted literals and `[…]` internal subset skipped whole; -1 if unclosed. */
function skipDoctype(xml: string, from: number): number {
  let quote = ''
  let subset = false
  for (let j = from; j < xml.length; j++) {
    const c = xml[j]
    if (quote !== '') {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (c === '[') subset = true
    else if (c === ']') subset = false
    else if (c === '>' && !subset) return j + 1
  }
  return -1
}

interface XmlStartTag {
  name: string
  attrs: Map<string, string>
  selfClosing: boolean
  /** Index just past the tag's `>`. */
  end: number
}

/** Read the start tag whose `<` is at `lt` — its name and attributes, values unquoted and decoded; `null` if malformed. */
function readStartTag(xml: string, lt: number): XmlStartTag | null {
  let j = readXmlName(xml, lt + 1)
  const name = xml.slice(lt + 1, j)
  if (name === '') return null
  const attrs = new Map<string, string>()
  for (;;) {
    j = skipXmlSpace(xml, j)
    if (xml.startsWith('/>', j)) return { name, attrs, selfClosing: true, end: j + 2 }
    if (xml[j] === '>') return { name, attrs, selfClosing: false, end: j + 1 }
    const k = readXmlName(xml, j)
    if (k === j) return null
    const attr = xml.slice(j, k)
    j = skipXmlSpace(xml, k)
    if (xml[j] !== '=') return null
    j = skipXmlSpace(xml, j + 1)
    const quote = xml[j]
    if (quote !== '"' && quote !== "'") return null
    const e = xml.indexOf(quote, j + 1)
    if (e < 0) return null
    attrs.set(attr, decodeXmlText(xml.slice(j + 1, e)))
    j = e + 1
  }
}

/** Index past the XML name starting at `i` (stops at whitespace, `/`, `>`, `=`, `<`, quotes). */
function readXmlName(xml: string, i: number): number {
  let j = i
  while (j < xml.length && !/[\s/>=<"']/.test(xml[j] as string)) j++
  return j
}

function skipXmlSpace(xml: string, i: number): number {
  let j = i
  while (j < xml.length && /\s/.test(xml[j] as string)) j++
  return j
}

/** The namespace declarations among a tag's attributes: prefix (`''` for the default) → URI. */
function namespaceDecls(attrs: Map<string, string>): Map<string, string> {
  const decls = new Map<string, string>()
  for (const [name, value] of attrs) {
    if (name === 'xmlns') decls.set('', value)
    else if (name.startsWith('xmlns:')) decls.set(name.slice(6), value)
  }
  return decls
}

/** Whether the element `qname`, under the namespace `scopes` (innermost last), is `local` in the OData metadata namespace. */
function isODataElement(qname: string, scopes: Map<string, string>[], local: string): boolean {
  const colon = qname.indexOf(':')
  const prefix = colon < 0 ? '' : qname.slice(0, colon)
  if ((colon < 0 ? qname : qname.slice(colon + 1)) !== local) return false
  for (let s = scopes.length - 1; s >= 0; s--) {
    const uri = scopes[s]?.get(prefix)
    if (uri !== undefined) return uri === ODATA_METADATA_NS
  }
  return false
}

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

/** Decode the predefined and numeric character references; an unknown or out-of-range one is left as written. */
function decodeXmlText(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(lt|gt|amp|quot|apos));/g, (ref, hex, dec, named) => {
    if (named !== undefined) return XML_NAMED_ENTITIES[named] ?? ref
    const cp = Number.parseInt(hex ?? dec, hex !== undefined ? 16 : 10)
    return isXmlChar(cp) ? String.fromCodePoint(cp) : ref
  })
}

/** Whether `cp` is a character XML allows (XML 1.0 §2.2 `Char`). */
function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  )
}

/** Trim + cap a raw response body for use as a diagnostic snippet. */
function truncateRaw(s: string, max: number): string {
  const t = s.trim()
  if (t.length <= max) return t
  return `${t.slice(0, max)}… (${t.length - max} more chars)`
}
