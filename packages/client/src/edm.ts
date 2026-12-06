// packages/client/src/edm.ts
//
// The type contract of 0.14 (#368) — one rule per `Edm.*` type for the three ways a value crosses the wire: read
// from a reply (`readScalar`), written in a body (`writeScalar`), written as a literal in a URL (`literalOfType`).
// Every rule reads the type the schema declares, never what a value looks like.

import { type DataShape, DEFAULT_SHAPE } from './connection.js'
import { InvalidArgumentError, ParseError, SchemaGapError } from './errors.js'
import { formatNumberLiteral } from './format-number.js'
import { noScrub, type Scrub } from './http/secrets.js'
import { OneCDateTime } from './one-c-datetime.js'
import { setOwn } from './own-key.js'
import { GUID_RE, isDate } from './scalars.js'
import { formatInZone } from './timezone.js'
import { ONEC_EMPTY_DATE } from './types/core.js'

/**
 * A JSON number of a reply whose text is not what `String(value)` writes —
 * `1.10`, `1E2`, `12345678901234567.89` — kept with that text so a fractional
 * field can be checked against it (`decimalMode: 'number'`) or read as it
 * (`'string'`). Only the slow path of {@link parseReplyJson} makes one; every
 * value of a field outside the schema is unwrapped back to its number.
 *
 * @internal
 */
export class RawNumber {
  constructor(
    readonly source: string,
    readonly value: number,
  ) {}
}

/**
 * A numeric token of a reply that a `number` may not hold exactly — 16 or more
 * characters of digits and `.`, or an exponent — after a `:`, `,` or `[` (a
 * value, not a key). Tokens shorter than that, with no exponent, hold at most
 * 15 significant digits, which every `number` holds exactly. Digits inside a
 * string (a 20-digit bank account) may match too: that costs the slow path for
 * the page, never a value.
 */
const LONG_NUMBER = /[:,[]\s*-?(?:\d[\d.]{15,}|\d+(?:\.\d+)?[eE])/

/**
 * A reply body parsed — on the fast path by `JSON.parse` alone, where no
 * numeric token could lose precision as a `number` ({@link LONG_NUMBER}); on
 * the slow path with a reviver that reads each number's source text (Node's
 * `JSON.parse` source access), keeping a {@link RawNumber} wherever the text
 * is not what `String(value)` writes. `decimalMode: 'string'` always takes the
 * slow path: the text is the value. Measured on a 10 000-row page of УТ 11.5
 * (77 MB, 420 000 numbers): the fast path costs ≈ +30 ms over a bare parse, the
 * reviver ≈ +270 ms — taken only where a page needs it.
 *
 * @internal
 */
export function parseReplyJson(body: string, shape: DataShape | undefined): unknown {
  return parseReply(body, shape).value
}

/** {@link parseReplyJson}, with the path it took — `slow` where a {@link RawNumber} may be in the value. @internal */
export function parseReply(body: string, shape: DataShape | undefined): { value: unknown; slow: boolean } {
  if (!takesSlowPath(body, shape)) return { value: JSON.parse(body), slow: false }
  const value: unknown = JSON.parse(body, (_key, v: unknown, context?: { source?: string }) => {
    if (typeof v !== 'number') return v
    const source = context?.source
    return source !== undefined && source !== String(v) ? new RawNumber(source, v) : v
  })
  return { value, slow: true }
}

/**
 * Whether {@link parseReplyJson} reads `body` through `JSON.parse`'s source
 * access — the only path that makes a {@link RawNumber}.
 *
 * @internal
 */
export function takesSlowPath(body: string, shape: DataShape | undefined): boolean {
  return (shape?.decimalMode ?? DEFAULT_SHAPE.decimalMode) === 'string' || LONG_NUMBER.test(body)
}

/**
 * `v` with every {@link RawNumber} in it put back to its number — a value
 * outside the schema, read as it came. One pass: an array or object nothing
 * changed in is returned as it was.
 */
export function plainJson(v: unknown): unknown {
  if (v instanceof RawNumber) return v.value
  if (Array.isArray(v)) {
    let changed = false
    const out = v.map((x) => {
      const y = plainJson(x)
      if (y !== x) changed = true
      return y
    })
    return changed ? out : v
  }
  if (typeof v === 'object' && v !== null) {
    let out: Record<string, unknown> | undefined
    for (const [k, x] of Object.entries(v)) {
      const y = plainJson(x)
      if (y === x) continue
      // The first change copies the object (own keys, `__proto__` included, as `setOwn` writes them); each later
      // one writes its field alone.
      if (out === undefined) {
        out = {}
        for (const [ck, cx] of Object.entries(v)) setOwn(out, ck, cx)
      }
      setOwn(out, k, y)
    }
    return out ?? v
  }
  return v
}

/** The integer `Edm.*` types a JSON number carries, each with its range. */
const INTEGER_RANGE: Readonly<Record<string, readonly [number, number]>> = {
  'Edm.Byte': [0, 255],
  'Edm.SByte': [-128, 127],
  'Edm.Int16': [-32768, 32767],
  'Edm.Int32': [-2147483648, 2147483647],
}

/** The fractional `Edm.*` types — `decimalMode`'s. `Edm.Decimal` comes as a JSON string in OData V3. */
const FRACTIONAL = new Set(['Edm.Double', 'Edm.Single', 'Edm.Decimal'])

/**
 * A decimal number as text, in JSON's own grammar — what a fractional value may
 * be written as (it goes into a JSON number as written, `JSON.rawJSON`, or a
 * URL literal), and what an `Edm.Decimal` is read from. `.5`, `1.`, `01` are none.
 */
const DECIMAL_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

/** A decimal integer as text. */
const INTEGER_TEXT = /^-?\d+$/

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/** The `Edm.*` types the contract covers; any other is refused, read or written. */
export function isSupportedEdm(type: string): boolean {
  return (
    type === 'Edm.String' ||
    type === 'Edm.Boolean' ||
    type === 'Edm.Guid' ||
    type === 'Edm.DateTime' ||
    type === 'Edm.Int64' ||
    type === 'Edm.Binary' ||
    type === 'Edm.Stream' ||
    Object.hasOwn(INTEGER_RANGE, type) ||
    FRACTIONAL.has(type)
  )
}

/** What a read of one value needs: the zone its dates are read in and the client's shape. */
export interface ReadScalarContext {
  readonly serverTimezone: string
  readonly shape: DataShape
}

/**
 * A non-null JSON scalar of a reply as the value of the `Edm.*` type `type`:
 *
 * - `Edm.String`, `Edm.Binary`, `Edm.Stream` — a string, as it came;
 * - `Edm.Boolean` — a boolean;
 * - `Edm.Guid` — a string in the 8-4-4-4-12 form;
 * - `Edm.DateTime` — a {@link OneCDateTime} carrying the client's zone; the
 *   empty date `0001-01-01T00:00:00` is `null`;
 * - `Edm.Byte` / `SByte` / `Int16` / `Int32` — a JSON number, an integer in
 *   the type's range;
 * - `Edm.Int64` — per `int64Mode`: a `number` (past ±(2^53 − 1) a
 *   `ParseError`), a `bigint`, or exactly the text sent;
 * - `Edm.Double` / `Single` / `Decimal` — per `decimalMode`: a `number` equal,
 *   as a decimal value, to the text sent (else a `ParseError`), or exactly
 *   that text.
 *
 * Any other JSON type, a value out of range, or an `Edm.*` type outside this
 * list is a `ParseError` naming `at` — never a value handed over unread.
 *
 * @internal
 */
export function readScalar(v: unknown, type: string, ctx: ReadScalarContext, at: string): unknown {
  const raw = v instanceof RawNumber ? v : undefined
  const value = raw !== undefined ? raw.value : v
  // A message quotes `v` — a number by the text it was sent as, which its value may have lost digits of (#364).
  if (type === 'Edm.String' || type === 'Edm.Binary' || type === 'Edm.Stream')
    return expect(value, v, 'string', type, at)
  if (type === 'Edm.Boolean') return expect(value, v, 'boolean', type, at)
  if (type === 'Edm.Guid') {
    if (typeof value !== 'string') throw gap(at, type, v)
    // A string of another form: the field became a string, or the value is corrupt.
    if (!GUID_RE.test(value)) throw malformed(at, type, v)
    return value
  }
  if (type === 'Edm.DateTime') return readDateTime(value, ctx.serverTimezone, at, v)
  const range = INTEGER_RANGE[type]
  if (range !== undefined) {
    // An integer by its decimal value: `5.0` is 5; `1.0000000000000001`, which JSON reads as 1, is none.
    const integral = typeof value === 'number' && Number.isInteger(value) && exactAsNumber(raw, value)
    // A fraction or a value past the range is the base's number of another precision — a type change, as another
    // JSON type is.
    if (!integral || value < range[0] || value > range[1]) throw gap(at, type, v)
    return value === 0 ? 0 : value
  }
  if (type === 'Edm.Int64') return readInt64(value, raw, ctx.shape.int64Mode ?? DEFAULT_SHAPE.int64Mode, at)
  if (FRACTIONAL.has(type))
    return readFractional(value, raw?.source, ctx.shape.decimalMode ?? DEFAULT_SHAPE.decimalMode, type, at)
  throw new ParseError(`Field ${at}: type ${type} is not supported by the client`)
}

/** The local name of the type 1С names for a composite value that is `Неопределено` (docs 17.4 "Type"). @internal */
export const UNDEFINED_TYPE = 'Undefined'

/** The `Edm.*` types a composite value may name in `<P>_Type` (docs 17.4, the type table) — the contract's, less binary. */
function isCompositeEdm(type: string): boolean {
  return isSupportedEdm(type) && type !== 'Edm.Binary' && type !== 'Edm.Stream'
}

/**
 * The value of a composite-type field (`<P>`, `Edm.String` in the EDMX) whose
 * row names an `Edm.*` type in `<P>_Type` (#389) — by that type's rule of
 * {@link readScalar}, as 1С sends it (the value "as a string", docs 17.4:
 * `"true"`, `"123.45"`, `"2026-01-15T00:00:00"`) or as a JSON value of that
 * type (`true`, `123.45`):
 *
 * - `Edm.Boolean` — `"true"` / `"false"` or a boolean → a boolean;
 * - an integer type — a decimal integer string or a JSON number → by its rule
 *   (range, `int64Mode`);
 * - `Edm.Double` / `Single` / `Decimal` — a decimal string or a JSON number →
 *   by its rule (`decimalMode`, the text checked);
 * - `Edm.DateTime` — its text → a `OneCDateTime`, the empty date `null`;
 * - `Edm.String`, `Edm.Guid` — a string, a GUID checked.
 *
 * A value that does not read by the type its row names — `"abc"` for
 * `Edm.Boolean`, an integer out of range, a fraction a number does not hold
 * — or a type outside the contract (`Edm.Binary`, an unknown `Edm.*`) is a
 * `ParseError` naming the field, `typeKey` and the value: never a
 * `SchemaGapError` — the type is the row's data, which no refresh of the
 * schema changes.
 *
 * @internal
 */
export function readCompositeScalar(
  v: unknown,
  type: string,
  ctx: ReadScalarContext,
  at: string,
  typeKey: string,
): unknown {
  if (!isCompositeEdm(type)) {
    throw new ParseError(
      `Field ${at}: type ${type} named in ${typeKey} is not supported by the client (the value: ${describe(v)})`,
    )
  }
  try {
    return readScalar(asWireForm(v, type), type, ctx, at)
  } catch (e) {
    if (!(e instanceof ParseError)) throw e
    // The rule's own account, rid of the gap's kind: a value of another form than its row's type is corrupt data.
    // The value as 1С sent it, the field named once.
    const detail = e.message.replace(`Field ${at}: `, '').replace(` field ${at}: `, ': ')
    throw new ParseError(`Field ${at} (${type}, named in ${typeKey}; sent ${describe(v)}): ${detail}`, { cause: e })
  }
}

/**
 * A composite value in the JSON form {@link readScalar} takes for `type`: a
 * string of a boolean, an integer or a fractional type as the value it
 * writes (a number kept with its text), a JSON number of an `Edm.Decimal` as
 * its text; anything else as it came — for the rule to refuse.
 */
function asWireForm(v: unknown, type: string): unknown {
  if (typeof v === 'string') {
    if (type === 'Edm.Boolean') return v === 'true' ? true : v === 'false' ? false : v
    if (Object.hasOwn(INTEGER_RANGE, type)) return INTEGER_TEXT.test(v) ? new RawNumber(v, Number(v)) : v
    if (type !== 'Edm.Decimal' && FRACTIONAL.has(type)) {
      return DECIMAL_TEXT.test(v) ? new RawNumber(v, Number(v)) : v
    }
    return v
  }
  if (type === 'Edm.Decimal') {
    if (v instanceof RawNumber) return v.source
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return v
}

/**
 * A composite-type field's value (`<P>`) in the form 1С takes for it — the
 * value "as a string" (docs 17.4; how 1С takes a written value is read from
 * its documentation, not checked by a write) — by the type `typeName` the
 * same body names in `<P>_Type` (#389): where that is an `Edm.*` type, the
 * value is checked by {@link writeScalar}'s rule and written as its text
 * (`true` → `"true"`, a number → its decimal text, a `OneCDateTime` / `Date`
 * → `YYYY-MM-DDTHH:mm:ss`) — its own text taken too where it reads by the
 * type (`"true"`, `"1.5"`, `"2026-01-15T00:00:00"`); `null` stays `null`. Any other type — a reference
 * (`StandardODATA.Catalog_X`: its GUID), an enumeration, `StandardODATA.Undefined`
 * — or none named takes a string, as the EDMX declares the field: anything
 * else is an `InvalidArgumentError` naming `at` and `typeKey`.
 *
 * @internal
 */
export function writeCompositeScalar(
  v: unknown,
  typeName: unknown,
  serverTimezone: string,
  at: string,
  typeKey: string,
): string | null {
  const value = scalarOf(v)
  if (value === null) {
    // What a read gave `null` for goes back as 1С sent it: the empty date of an `Edm.DateTime`, the empty value of a
    // composite that is `Неопределено` (docs 17.4: `<d:РеквизитСоставной/>`).
    if (typeName === 'Edm.DateTime') return ONEC_EMPTY_DATE
    if (typeof typeName === 'string' && typeName.endsWith(`.${UNDEFINED_TYPE}`)) return ''
    return null
  }
  if (typeof typeName !== 'string' || !typeName.startsWith('Edm.')) {
    if (typeof value === 'string') return value
    const named = typeof typeName === 'string' ? `${typeKey} names ${typeName}` : `${typeKey} names none`
    throw new InvalidArgumentError(
      `Cannot write field ${JSON.stringify(at)}: a composite value is written as a string unless ${typeKey} names its Edm type (${named}), got ${describe(v)}`,
      { argument: at, received: v },
    )
  }
  if (!isCompositeEdm(typeName)) {
    throw new InvalidArgumentError(
      `Cannot write field ${JSON.stringify(at)}: type ${typeName} named in ${typeKey} is not supported by the client`,
      { argument: at, received: v },
    )
  }
  // The value's own text, as a read under 0.14 gave it, is taken where it reads by the type: `writeScalar` takes an
  // integer's, a fraction's and a date-time's; a boolean's is `"true"` / `"false"`.
  if (typeName === 'Edm.Boolean' && (value === 'true' || value === 'false')) return value
  if (FRACTIONAL.has(typeName)) {
    const text = decimalTextOf(value, at)
    if (text === undefined) throw cannotWrite(at, typeName, v, 'a finite number or a decimal string')
    // One form whatever the value came as: `1e5` and `100000` both go as `100000`, which 1С reads as a number.
    return plainDecimal(text)
  }
  const wire = writeScalar(value, typeName, serverTimezone, at)
  return typeof wire === 'string' ? wire : String(wire)
}

function expect(v: unknown, sent: unknown, kind: 'string' | 'boolean', type: string, at: string): unknown {
  if (typeof v !== kind) throw gap(at, type, sent)
  return v
}

function readDateTime(v: unknown, serverTimezone: string, at: string, sent: unknown = v): OneCDateTime | null {
  if (typeof v !== 'string') {
    throw new SchemaGapError(`Edm.DateTime field ${at}: expected a date-time string or null, got ${describe(sent)}`, [
      at,
    ])
  }
  if (v === ONEC_EMPTY_DATE) return null
  try {
    return OneCDateTime.parse(v, serverTimezone)
  } catch (err) {
    if (!(err instanceof InvalidArgumentError)) throw err
    // The field became a string, or the value is corrupt: a soft gap, with the parse's own account of it — save
    // where the value holds a credential, which that account would quote cut before it is scrubbed (#364).
    const detail = replyScrub(v) === v ? err.message : `expected a 1С date-time, got ${describe(v)}`
    throw new SchemaGapError(`Edm.DateTime field ${at}: ${detail}`, [at], { soft: true, cause: err })
  }
}

/** Whether a JSON number's text — where the slow path kept it — is the decimal value of `value`. */
function exactAsNumber(raw: RawNumber | undefined, value: number): boolean {
  return raw === undefined || sameDecimal(raw.source, String(value))
}

function readInt64(v: unknown, raw: RawNumber | undefined, mode: 'number' | 'bigint' | 'string', at: string): unknown {
  // A JSON number is no Edm.Int64 by the OData V3 spec, but a whole one in the safe range costs no value: read by
  // its value (`5.0` is 5), whichever path parsed the page.
  const text =
    typeof v === 'string'
      ? v
      : typeof v === 'number' && Number.isSafeInteger(v) && exactAsNumber(raw, v)
        ? String(v === 0 ? 0 : v)
        : undefined
  const n = text !== undefined ? int64OfText(text) : undefined
  if (n === undefined) {
    // Another JSON type, or a number of another precision, is a type change; a string of another form is one or a
    // corrupt value.
    const message = `Edm.Int64 field ${at}: expected a 64-bit integer string, a safe integer or null, got ${describe(raw ?? v)}`
    throw new SchemaGapError(message, [at], { soft: typeof v === 'string' })
  }
  if (mode === 'string') return text
  if (mode === 'bigint') return n
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new ParseError(
      `Edm.Int64 field ${at}: ${text} is past ±(2^53 − 1), which a number does not hold exactly — read it with int64Mode 'bigint' or 'string'`,
    )
  }
  const num = Number(n)
  return num === 0 ? 0 : num // `-0` reads as 0, as it reads as 0n
}

/**
 * `v` as a `bigint` where it is a decimal integer within the signed 64-bit
 * range, else `undefined`. Past 19 significant digits it is out of range
 * without `BigInt` ever reading it.
 */
function int64OfText(v: string): bigint | undefined {
  if (!INTEGER_TEXT.test(v)) return undefined
  const significant = v.length - (v.match(/^-?0*/)?.[0].length ?? 0)
  if (significant > 19) return undefined
  const n = BigInt(v)
  return n >= INT64_MIN && n <= INT64_MAX ? n : undefined
}

function readFractional(
  v: unknown,
  source: string | undefined,
  mode: 'number' | 'string',
  type: string,
  at: string,
): unknown {
  // OData V3 JSON: an `Edm.Double` / `Edm.Single` is a JSON number, an `Edm.Decimal` its decimal text in a string.
  const text =
    type === 'Edm.Decimal'
      ? typeof v === 'string' && DECIMAL_TEXT.test(v)
        ? v
        : undefined
      : typeof v === 'number' && Number.isFinite(v)
        ? (source ?? String(v))
        : undefined
  if (text === undefined) {
    // A Decimal's string that is no decimal text: a type change or a corrupt value; another JSON type: a type change.
    throw type === 'Edm.Decimal' && typeof v === 'string'
      ? malformed(at, type, v)
      : gap(at, type, source !== undefined ? new RawNumber(source, v as number) : v)
  }
  if (mode === 'string') return text
  const n = typeof v === 'number' ? v : Number(text)
  if (!Number.isFinite(n) || !sameDecimal(text, String(n))) {
    throw new ParseError(
      `${type} field ${at}: ${replyScrub(text).slice(0, 60)} does not survive a number without loss — read it with shape.decimalMode 'string' (the client's, or the connection's shape — an MCP connection's included), or leave the field out of $select`,
    )
  }
  return n === 0 ? 0 : n
}

/**
 * Whether two decimal texts are one decimal value — `1.10` and `1.1`, `1E2`
 * and `100`, `-0` and `0` are; `12345678901234567.89` and `12345678901234568`
 * are not.
 *
 * @internal
 */
export function sameDecimal(a: string, b: string): boolean {
  return canonicalDecimal(a) === canonicalDecimal(b)
}

function canonicalDecimal(s: string): string {
  const m = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s)
  if (m === null) return s
  const [, sign, int = '', frac = '', exp = '0'] = m
  let digits = `${int}${frac}`
  let e = Number(exp) - frac.length
  digits = digits.replace(/^0+/, '')
  if (digits === '') return '0'
  const trailing = /0+$/.exec(digits)?.[0].length ?? 0
  digits = digits.slice(0, digits.length - trailing)
  e += trailing
  return `${sign}${digits}e${e}`
}

/**
 * A value of a write body as the wire value of the `Edm.*` type `type`, or an
 * `InvalidArgumentError` naming `at`:
 *
 * - `Edm.DateTime` — a {@link OneCDateTime}, its wire text (checked), or a
 *   `Date` (its clock in `serverTimezone`, milliseconds dropped — 1С keeps whole
 *   seconds, and the value must read back); `null` → the empty date;
 * - `Edm.Int64` — a safe-integer `number`, a `bigint` or a decimal integer
 *   string, within 64 bits → the decimal string 1С takes;
 * - `Edm.Byte` / `SByte` / `Int16` / `Int32` — the same, within the type's
 *   range → a JSON number;
 * - `Edm.Double` / `Single` — a finite `number`, or a decimal string (JSON's
 *   grammar) sent as written (`JSON.rawJSON`), no digit lost; `Edm.Decimal` →
 *   its decimal text (a `number` written out, no exponent);
 * - `Edm.Guid` — a string in the 8-4-4-4-12 form; `Edm.Boolean` — a boolean;
 *   `Edm.String` / `Binary` / `Stream` — a string.
 *
 * Whether a value may be written depends on the value alone, never on this
 * client's read modes (`int64Mode`, `decimalMode`): another client may read
 * what this one writes. Refused is only what is inexact or what 1С does not
 * take — a `number` past ±(2^53 − 1) for `Edm.Int64`, a fraction where an
 * integer goes, a value out of its type's range, `NaN` / `±Infinity`, a text
 * that is no decimal. A `bigint` past 2^53 and an exact decimal text are
 * written in every mode; reading them back in a mode that cannot hold them is
 * that read's `ParseError`, with its hint. `null` is `null` for every other
 * type. Boxed scalars count as what they hold.
 *
 * @internal
 */
export function writeScalar(v: unknown, type: string, serverTimezone: string, at: string): unknown {
  const value = scalarOf(v)
  if (type === 'Edm.DateTime') return writeDateTime(value, serverTimezone, at)
  if (value === null) return null
  if (type === 'Edm.String' || type === 'Edm.Binary' || type === 'Edm.Stream') {
    if (typeof value !== 'string') throw cannotWrite(at, type, v)
    return value
  }
  if (type === 'Edm.Boolean') {
    if (typeof value !== 'boolean') throw cannotWrite(at, type, v)
    return value
  }
  if (type === 'Edm.Guid') {
    if (typeof value !== 'string' || !GUID_RE.test(value))
      throw cannotWrite(at, type, v, 'a GUID in the 8-4-4-4-12 form')
    return value
  }
  const range = INTEGER_RANGE[type]
  if (range !== undefined || type === 'Edm.Int64') {
    const n = integerOf(value)
    const [min, max] = range !== undefined ? [BigInt(range[0]), BigInt(range[1])] : [INT64_MIN, INT64_MAX]
    if (n === undefined || n < min || n > max) throw cannotWrite(at, type, v, 'an integer in its range')
    return type === 'Edm.Int64' ? String(n) : Number(n)
  }
  if (FRACTIONAL.has(type)) {
    const text = decimalTextOf(value, at)
    if (text === undefined) throw cannotWrite(at, type, v, 'a finite number or a decimal string')
    if (type === 'Edm.Decimal') return text
    return typeof value === 'number' ? value : rawJson(text)
  }
  throw new InvalidArgumentError(
    `Cannot write field ${JSON.stringify(at)}: type ${type} is not supported by the client`,
    { argument: at, received: v },
  )
}

function writeDateTime(v: unknown, serverTimezone: string, at: string): string {
  if (v === null) return ONEC_EMPTY_DATE
  try {
    return (
      dateTimeText(v, serverTimezone, false) ??
      throwCannotWrite(at, 'Edm.DateTime', v, 'a OneCDateTime, its wire text or a Date')
    )
  } catch (err) {
    if (!(err instanceof InvalidArgumentError) || err.argument === at) throw err
    throw new InvalidArgumentError(`Cannot write field ${JSON.stringify(at)}: ${err.message}`, {
      argument: at,
      received: v,
      cause: err,
    })
  }
}

/**
 * The wire text of a date-time value — a {@link OneCDateTime}, its wire text
 * (checked), or a `Date` (its clock in `serverTimezone`) — else `undefined`.
 * With `keepMs` (a literal) a `Date`'s non-zero millisecond part is kept as
 * `.SSS`, as `formatInZone` writes it, so a filter bound is never moved by a
 * fraction of a second; a write drops it — 1С keeps whole seconds, and a value
 * written must read back. A value
 * that names no date-time is the `InvalidArgumentError` of its parser, for the
 * caller to name.
 */
function dateTimeText(v: unknown, serverTimezone: string, keepMs: boolean): string | undefined {
  if (OneCDateTime.isOneCDateTime(v)) return v.toString()
  if (typeof v === 'string') return OneCDateTime.parse(v).toString()
  if (isDate(v)) return keepMs ? formatInZone(v, serverTimezone) : OneCDateTime.fromDate(v, serverTimezone).toString()
  return undefined
}

/** A value as a `bigint` where it is an integer — a safe-integer `number`, a `bigint`, a decimal integer string. */
function integerOf(v: unknown): bigint | undefined {
  if (typeof v === 'number') return Number.isSafeInteger(v) ? BigInt(v) : undefined
  if (typeof v === 'bigint') return v
  if (typeof v === 'string' && INTEGER_TEXT.test(v) && v.replace(/^-?0*/, '').length <= 19) return BigInt(v)
  return undefined
}

/**
 * A fractional value as decimal text — a finite `number` written out with no
 * exponent (`formatNumberLiteral`: `1e-7` → `0.0000001`), a `bigint`, a decimal
 * string in JSON's grammar as written.
 */
function decimalTextOf(v: unknown, at: string): string | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? formatNumberLiteral(v, at) : undefined
  if (typeof v === 'bigint') return String(v)
  // A text JSON would read as no finite number (`1e309`) is none: it could not read back.
  if (typeof v === 'string' && DECIMAL_TEXT.test(v) && Number.isFinite(Number(v))) return v
  return undefined
}

/**
 * A decimal text with its exponent written out — `1e-7` → `0.0000001`,
 * `1.5E3` → `1500` — digit for digit, for a URL literal, which 1С may not read
 * in exponent form. A text without one as it is.
 */
function plainDecimal(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text)
  if (m === null) return text
  const [, sign, int = '', frac = '', exp = '0'] = m
  const digits = `${int}${frac}`
  const point = int.length + Number(exp)
  const whole =
    point <= 0
      ? '0'
      : digits
          .slice(0, point)
          .padEnd(point, '0')
          .replace(/^0+(?=\d)/, '')
  const fraction = point <= 0 ? `${'0'.repeat(-point)}${digits}` : digits.slice(point)
  const trimmed = fraction.replace(/0+$/, '')
  return `${sign}${whole}${trimmed === '' ? '' : `.${trimmed}`}`
}

/** `JSON.rawJSON(text)` — Node 21+: a JSON number written as `text`, no digit lost. */
function rawJson(text: string): unknown {
  return (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(text)
}

/** Whether `v` is what `JSON.rawJSON` made — a scalar to the serialization, not an object. */
export function isRawJson(v: unknown): boolean {
  return (JSON as unknown as { isRawJSON(v: unknown): boolean }).isRawJSON(v)
}

/**
 * The OData literal of `v` compared with — or keying — a field of the
 * `Edm.*` type `type`, `null` as `null`:
 *
 * - `Edm.Guid` → `guid'…'` (a GUID string);
 * - `Edm.DateTime` → `datetime'…'` from a {@link OneCDateTime}, its wire text
 *   or a `Date` (its clock in `serverTimezone`, a millisecond part kept);
 * - the integer types and `Edm.Int64` → bare digits, within the type's range;
 *   the fractional types → a bare decimal, never an exponent;
 * - `Edm.Boolean` → `true` / `false`;
 * - `Edm.String`, `Edm.Binary`, `Edm.Stream` → a quoted string, `'` doubled.
 *
 * A value of another kind than the type takes, or an `Edm.*` type outside the
 * contract, is an `InvalidArgumentError` naming `argument`, its message led by
 * `label`. `undefined` for a type that is no `Edm.*` (an enumeration's), which
 * the caller writes by the value's own JS type.
 *
 * @internal
 */
export function literalOfType(
  v: unknown,
  type: string,
  serverTimezone: string,
  argument: string,
  label = `Value for "${argument}"`,
): string | undefined {
  const value = scalarOf(v)
  if (value === null) return 'null'
  const refuse = (what: string, cause?: unknown): never => {
    throw new InvalidArgumentError(`${label} must be ${what}: the schema types the field ${type}`, {
      argument,
      received: v,
      ...(cause !== undefined ? { cause } : {}),
    })
  }
  if (type === 'Edm.Guid') {
    if (typeof value !== 'string' || !GUID_RE.test(value)) refuse('a GUID (8-4-4-4-12 hex form)')
    return `guid'${value as string}'`
  }
  if (type === 'Edm.DateTime') {
    let text: string | undefined
    try {
      text = dateTimeText(value, serverTimezone, true)
    } catch (err) {
      if (!(err instanceof InvalidArgumentError)) throw err
      refuse(`a date-time of 1С (${err.message})`, err)
    }
    return `datetime'${text ?? refuse('a OneCDateTime, its wire text or a Date')}'`
  }
  const range = INTEGER_RANGE[type]
  if (range !== undefined || type === 'Edm.Int64') {
    const n = integerOf(value)
    const [min, max] = range !== undefined ? [BigInt(range[0]), BigInt(range[1])] : [INT64_MIN, INT64_MAX]
    if (n === undefined || n < min || n > max) refuse('an integer in its range')
    return String(n)
  }
  if (FRACTIONAL.has(type)) {
    return plainDecimal(decimalTextOf(value, argument) ?? refuse('a finite number or a decimal string'))
  }
  if (type === 'Edm.Boolean') {
    if (typeof value !== 'boolean') refuse('a boolean')
    return value ? 'true' : 'false'
  }
  if (type === 'Edm.String' || type === 'Edm.Binary' || type === 'Edm.Stream') {
    if (typeof value !== 'string') refuse('a string')
    return `'${(value as string).replace(/'/g, "''")}'`
  }
  if (type.startsWith('Edm.')) {
    throw new InvalidArgumentError(`${label}: type ${type} is not supported by the client`, { argument, received: v })
  }
  return undefined
}

/**
 * A `Number`, `String` or `Boolean` object — told by its slot — as the
 * primitive `JSON.stringify` would write for it: `Number(v)` / `String(v)`
 * (an overridden `valueOf` / `toString` read once), a `Boolean`'s slot. Any
 * other value as it is.
 *
 * @internal
 */
export function scalarOf(v: unknown): unknown {
  if (typeof v !== 'object' || v === null) return v
  if (hasSlot(Number.prototype.valueOf, v)) return Number(v)
  if (hasSlot(String.prototype.valueOf, v)) return String(v)
  if (hasSlot(Boolean.prototype.valueOf, v)) return Boolean.prototype.valueOf.call(v)
  return v
}

/** Whether `unboxer` (a primitive wrapper's own `valueOf`) reads `v` — it throws for anything but its kind. */
function hasSlot(unboxer: (this: unknown) => unknown, v: object): boolean {
  try {
    unboxer.call(v)
    return true
  } catch {
    return false
  }
}

/** A value whose JSON type does not fit its field's declared type — the schema departing from the reply. */
function gap(at: string, type: string, v: unknown): ParseError {
  return new SchemaGapError(`Field ${at}: expected a value of ${type}, got ${describe(v)}`, [at])
}

/**
 * A value of the right JSON type in a form its type does not take — the field's type changed (`Edm.Guid` to
 * `Edm.String`), or the value is corrupt: a soft gap, which a refresh settles or shows corrupt.
 */
function malformed(at: string, type: string, v: unknown, cause?: unknown): ParseError {
  return new SchemaGapError(`Field ${at}: expected a value of ${type}, got ${describe(v)}`, [at], {
    soft: true,
    ...(cause !== undefined ? { cause } : {}),
  })
}

function cannotWrite(at: string, type: string, v: unknown, what?: string): InvalidArgumentError {
  return new InvalidArgumentError(
    `Cannot write field ${JSON.stringify(at)}: ${type} takes ${what ?? (type === 'Edm.Boolean' ? 'a boolean' : 'a string')}, got ${describe(v)}`,
    { argument: at, received: v },
  )
}

function throwCannotWrite(at: string, type: string, v: unknown, what: string): never {
  throw cannotWrite(at, type, v, what)
}

/**
 * The scrub of the reply being read (#364) — set by {@link underScrub} for
 * the synchronous span of one parse: a value a message quotes is scrubbed
 * before it is cut, so a credential the cut would split is still found.
 */
let replyScrub: Scrub = noScrub

/**
 * `run()` with `scrub` the scrub of every value its messages quote
 * ({@link scrubbed}). `run` is synchronous: no other parse interleaves.
 *
 * @internal
 */
export function underScrub<R>(scrub: Scrub | undefined, run: () => R): R {
  const before = replyScrub
  replyScrub = scrub ?? noScrub
  try {
    return run()
  } finally {
    replyScrub = before
  }
}

/** Whether a reply is being read with credentials to scrub ({@link underScrub}). @internal */
export function scrubActive(): boolean {
  return replyScrub !== noScrub
}

/** `s` scrubbed by the scrub of the reply being read — before a message cuts it. @internal */
export function scrubbed(s: string): string {
  return replyScrub(s)
}

/** A JSON value by its kind, for a message — never its content beyond a short scalar. */
function describe(v: unknown): string {
  // A number's text is scrubbed before it is cut, as a string's is: a password of digits is a number's text too.
  if (v instanceof RawNumber) return `number ${replyScrub(v.source).slice(0, 50)}`
  if (v === null) return 'null'
  if (v === undefined) return 'none'
  if (Array.isArray(v)) return 'an array'
  if (typeof v === 'object') return OneCDateTime.isOneCDateTime(v) ? `OneCDateTime ${String(v)}` : 'an object'
  if (typeof v === 'string') {
    const t = replyScrub(v)
    return `string ${JSON.stringify(t.length > 50 ? `${t.slice(0, 50)}…` : t)}`
  }
  return `${typeof v} ${replyScrub(String(v))}`
}
