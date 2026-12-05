// #368 — the type contract: one rule per Edm.* type, read / write / literal, by the OData V3 JSON format.
import { describe, expect, it } from 'vitest'
import {
  isRawJson,
  literalOfType,
  parseReplyJson,
  plainJson,
  RawNumber,
  readScalar,
  sameDecimal,
  writeScalar,
} from '../../src/edm.js'
import { InvalidArgumentError, ParseError } from '../../src/errors.js'
import { OneCDateTime } from '../../src/one-c-datetime.js'

const TZ = 'Europe/Moscow'
const G = '1b949f04-b71e-11ec-abb9-00155df1a804'
const ctx = (shape = {}) => ({ serverTimezone: TZ, shape })
const read = (v: unknown, type: string, shape = {}) => readScalar(v, type, ctx(shape), 'F')
const thrown = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (e) {
    return e
  }
  return undefined
}

describe('parseReplyJson — two paths', () => {
  it('keeps every number a number where no token could lose precision', () => {
    const v = parseReplyJson('{"a":1.10,"b":1.5,"c":"12345678901234567890"}', {}) as Record<string, unknown>
    // The fast path: a short token — `1.10` is 1.1 exactly as a decimal value.
    expect(v).toEqual({ a: 1.1, b: 1.5, c: '12345678901234567890' })
  })

  it('keeps the text of a long or exponent token whose number is not written so', () => {
    const v = parseReplyJson('{"a":12345678901234567.89,"b":1E2,"c":1.5}', {}) as Record<string, unknown>
    expect(v.a).toBeInstanceOf(RawNumber)
    expect((v.a as RawNumber).source).toBe('12345678901234567.89')
    expect((v.b as RawNumber).source).toBe('1E2')
    expect(v.c).toBe(1.5)
  })

  it("reads every number's text under decimalMode 'string'", () => {
    const v = parseReplyJson('{"a":1.10,"b":2}', { decimalMode: 'string' }) as Record<string, unknown>
    expect((v.a as RawNumber).source).toBe('1.10')
    expect(v.b).toBe(2)
  })

  it('takes the slow path for long digits inside a string, values unchanged', () => {
    const v = parseReplyJson('{"Счёт":"40702810900000012345","x":1.5}', {}) as Record<string, unknown>
    expect(v).toEqual({ Счёт: '40702810900000012345', x: 1.5 })
  })
})

describe('sameDecimal', () => {
  it.each([
    ['1.10', '1.1', true],
    ['1E2', '100', true],
    ['-0', '0', true],
    ['0.000', '0', true],
    ['12345678901234567.89', '12345678901234568', false],
    ['0.1', '0.1', true],
  ])('%s vs %s → %s', (a, b, same) => expect(sameDecimal(a, b)).toBe(same))
})

describe('readScalar', () => {
  it('reads strings, booleans and GUIDs by their JSON type', () => {
    expect(read('x', 'Edm.String')).toBe('x')
    expect(read(true, 'Edm.Boolean')).toBe(true)
    expect(read(G, 'Edm.Guid')).toBe(G)
    expect(read('QUJD', 'Edm.Binary')).toBe('QUJD')
  })

  it.each([
    [5, 'Edm.String'],
    ['false', 'Edm.Boolean'],
    ['not-a-guid', 'Edm.Guid'],
    [1, 'Edm.Guid'],
  ])('refuses %j for %s', (v, type) => expect(() => read(v, type)).toThrow(ParseError))

  it('reads a date-time as a OneCDateTime carrying the zone, the empty date as null', () => {
    const d = read('2026-01-01T10:00:00', 'Edm.DateTime') as OneCDateTime
    expect(OneCDateTime.isOneCDateTime(d)).toBe(true)
    expect(d.toString()).toBe('2026-01-01T10:00:00')
    expect(d.timeZone).toBe(TZ)
    expect(read('0001-01-01T00:00:00', 'Edm.DateTime')).toBeNull()
  })

  it.each([['2026-02-30T00:00:00'], ['2026-01-01T00:00:00.5'], ['2026-01-01T00:00:00Z']])(
    'refuses a date-time %j',
    (v) => expect(() => read(v, 'Edm.DateTime')).toThrow(ParseError),
  )

  it.each([
    ['Edm.Byte', 255, 256],
    ['Edm.SByte', -128, -129],
    ['Edm.Int16', 32767, 32768],
    ['Edm.Int32', -2147483648, 2147483648],
  ])('reads %s in its range only', (type, ok, out) => {
    expect(read(ok, type)).toBe(ok)
    expect(() => read(out, type)).toThrow(ParseError)
    expect(() => read(1.5, type)).toThrow(ParseError)
    expect(() => read(String(ok), type)).toThrow(ParseError)
  })

  it('reads Edm.Int64 per int64Mode, a number past 2^53 refused', () => {
    expect(read('9007199254740991', 'Edm.Int64')).toBe(9007199254740991)
    expect(() => read('9007199254740993', 'Edm.Int64')).toThrow(/past ±\(2\^53 − 1\)/)
    expect(read('9007199254740993', 'Edm.Int64', { int64Mode: 'bigint' })).toBe(9007199254740993n)
    expect(read('-0042', 'Edm.Int64', { int64Mode: 'string' })).toBe('-0042')
    expect(read(7, 'Edm.Int64')).toBe(7)
    expect(() => read('1.5', 'Edm.Int64')).toThrow(ParseError)
    expect(() => read('9223372036854775808', 'Edm.Int64', { int64Mode: 'bigint' })).toThrow(ParseError)
  })

  it('reads a fractional number checked against its text', () => {
    expect(read(1.5, 'Edm.Double')).toBe(1.5)
    expect(read(new RawNumber('1.10', 1.1), 'Edm.Double')).toBe(1.1)
    expect(read(new RawNumber('1E2', 100), 'Edm.Single')).toBe(100)
    const e = thrown(() => read(new RawNumber('12345678901234567.89', 12345678901234568), 'Edm.Double'))
    expect(e).toBeInstanceOf(ParseError)
    expect((e as Error).message).toMatch(
      /^Edm.Double field F: .*shape.decimalMode 'string'.*MCP connection.*out of \$select$/,
    )
    // OData V3 JSON: a Double is a JSON number, a Decimal its text in a string — neither stands for the other.
    expect(() => read('1.5', 'Edm.Double')).toThrow(ParseError)
    expect(() => read(1.5, 'Edm.Decimal')).toThrow(ParseError)
    expect(() => read('INF', 'Edm.Double')).toThrow(ParseError)
    expect(() => read(true, 'Edm.Double')).toThrow(ParseError)
  })

  it("reads Edm.Decimal from its V3 string, exactly under decimalMode 'string'", () => {
    expect(read('12.50', 'Edm.Decimal')).toBe(12.5)
    expect(read('12.50', 'Edm.Decimal', { decimalMode: 'string' })).toBe('12.50')
    expect(read(new RawNumber('1.10', 1.1), 'Edm.Double', { decimalMode: 'string' })).toBe('1.10')
    expect(read(2, 'Edm.Double', { decimalMode: 'string' })).toBe('2')
    expect(() => read('12345678901234567.89', 'Edm.Decimal')).toThrow(ParseError)
  })

  it.each([['Edm.DateTimeOffset'], ['Edm.Time'], ['Edm.Geography']])('refuses an unsupported %s', (type) => {
    expect(() => read('x', type)).toThrow(/is not supported by the client/)
  })
})

describe('writeScalar', () => {
  const write = (v: unknown, type: string) => writeScalar(v, type, TZ, 'F')

  it('writes a date-time from a OneCDateTime, its wire text or a Date; null as the empty date', () => {
    expect(write(OneCDateTime.of(2026, 1, 2, 3, 4, 5), 'Edm.DateTime')).toBe('2026-01-02T03:04:05')
    expect(write('2026-01-02T03:04:05', 'Edm.DateTime')).toBe('2026-01-02T03:04:05')
    // A write drops the milliseconds — 1С keeps whole seconds, and the value must read back.
    expect(write(new Date('2026-01-01T21:00:00.500Z'), 'Edm.DateTime')).toBe('2026-01-02T00:00:00')
    expect(write(new Date('2026-01-01T21:00:00Z'), 'Edm.DateTime')).toBe('2026-01-02T00:00:00')
    expect(write(null, 'Edm.DateTime')).toBe('0001-01-01T00:00:00')
    expect(() => write('2026-01-02', 'Edm.DateTime')).toThrow(InvalidArgumentError)
    expect(() => write(5, 'Edm.DateTime')).toThrow(InvalidArgumentError)
  })

  it('writes Edm.Int64 as its decimal string from a safe integer, a bigint or a string', () => {
    expect(write(42, 'Edm.Int64')).toBe('42')
    // A bigint past 2^53 is exact: written whatever this client reads Int64 as (master, #368).
    expect(write(9223372036854775807n, 'Edm.Int64')).toBe('9223372036854775807')
    expect(write('9223372036854775807', 'Edm.Int64')).toBe('9223372036854775807')
    expect(write('-17', 'Edm.Int64')).toBe('-17')
    expect(() => write(2 ** 53, 'Edm.Int64')).toThrow(InvalidArgumentError)
    expect(() => write(1.5, 'Edm.Int64')).toThrow(InvalidArgumentError)
    expect(() => write(9223372036854775808n, 'Edm.Int64')).toThrow(InvalidArgumentError)
  })

  it('writes the narrow integers as JSON numbers in range', () => {
    expect(write('12', 'Edm.Int16')).toBe(12)
    expect(write(255n, 'Edm.Byte')).toBe(255)
    expect(() => write(256, 'Edm.Byte')).toThrow(InvalidArgumentError)
  })

  it('writes a fractional number from a number, or a decimal string with no digit lost', () => {
    expect(write(1.5, 'Edm.Double')).toBe(1.5)
    // An exact decimal text is written as it is, whatever this client reads fractional numbers as (master, #368).
    const raw = write('12345678901234567.89', 'Edm.Double')
    expect(isRawJson(raw)).toBe(true)
    expect(JSON.stringify({ x: raw })).toBe('{"x":12345678901234567.89}')
    expect(write(1.5, 'Edm.Decimal')).toBe('1.5')
    expect(write(1e-7, 'Edm.Decimal')).toBe('0.0000001') // no exponent
    expect(isRawJson(write('1.5', 'Edm.Double'))).toBe(true)
    for (const text of ['.5', '1.', '01', '1.e5']) expect(() => write(text, 'Edm.Double')).toThrow(InvalidArgumentError)
    expect(() => write(Number.NaN, 'Edm.Double')).toThrow(InvalidArgumentError)
    expect(() => write('1,5', 'Edm.Double')).toThrow(InvalidArgumentError)
  })

  it('checks GUIDs, booleans and strings; boxed values count as what they hold', () => {
    expect(write(G, 'Edm.Guid')).toBe(G)
    expect(() => write('x', 'Edm.Guid')).toThrow(InvalidArgumentError)
    // biome-ignore lint/style/useConsistentBuiltinInstantiation: the boxed form is the point
    expect(write(new String('a'), 'Edm.String')).toBe('a')
    expect(() => write(1, 'Edm.String')).toThrow(InvalidArgumentError)
    expect(() => write('true', 'Edm.Boolean')).toThrow(InvalidArgumentError)
    expect(write(null, 'Edm.String')).toBeNull()
  })

  it('refuses an unsupported type', () => {
    expect(() => write('x', 'Edm.Time')).toThrow(/is not supported by the client/)
  })
})

describe('literalOfType', () => {
  const lit = (v: unknown, type: string) => literalOfType(v, type, TZ, 'F')

  it('writes each type as 1С takes it in a URL', () => {
    expect(lit(G, 'Edm.Guid')).toBe(`guid'${G}'`)
    expect(lit(OneCDateTime.of(2026, 1, 1), 'Edm.DateTime')).toBe("datetime'2026-01-01T00:00:00'")
    expect(lit('2026-01-01T00:00:00', 'Edm.DateTime')).toBe("datetime'2026-01-01T00:00:00'")
    expect(lit(new Date('2025-12-31T21:00:00Z'), 'Edm.DateTime')).toBe("datetime'2026-01-01T00:00:00'")
    expect(lit(9223372036854775807n, 'Edm.Int64')).toBe('9223372036854775807')
    expect(lit('7', 'Edm.Int32')).toBe('7')
    expect(lit(1.5, 'Edm.Double')).toBe('1.5')
    expect(lit('12345678901234567.89', 'Edm.Decimal')).toBe('12345678901234567.89')
    expect(lit(true, 'Edm.Boolean')).toBe('true')
    expect(lit("O'Brien", 'Edm.String')).toBe("'O''Brien'")
    expect(lit(null, 'Edm.String')).toBe('null')
  })

  it('reads no GUID off a string compared with an Edm.String field', () => {
    expect(lit(G, 'Edm.String')).toBe(`'${G}'`)
  })

  it.each([
    ['x', 'Edm.Guid'],
    ['2026-01-01', 'Edm.DateTime'],
    [1.5, 'Edm.Int64'],
    ['1', 'Edm.Boolean'],
    [5, 'Edm.String'],
  ])('refuses %j for %s', (v, type) => {
    expect(() => lit(v, type)).toThrow(InvalidArgumentError)
  })

  it('leaves a type outside the contract to the caller', () => {
    expect(lit('x', 'StandardODATA.Перечисление')).toBeUndefined()
  })
})

describe('review r-834356e2 — the edges of the contract', () => {
  it('reads an integer by its decimal value, whichever path parsed the page', () => {
    expect(read(new RawNumber('5.0', 5), 'Edm.Int64')).toBe(5)
    expect(read(5, 'Edm.Int64')).toBe(5)
    expect(read(new RawNumber('5.0', 5), 'Edm.Int16')).toBe(5)
    expect(() => read(new RawNumber('1.0000000000000001', 1), 'Edm.Int32')).toThrow(ParseError)
    expect(() => read(new RawNumber('1.0000000000000001', 1), 'Edm.Int64')).toThrow(ParseError)
  })

  it('refuses an integer literal out of its type range, and an Edm type outside the contract', () => {
    expect(() => literalOfType(256, 'Edm.Byte', TZ, 'F')).toThrow(/an integer in its range/)
    expect(() => literalOfType(2147483648, 'Edm.Int32', TZ, 'F')).toThrow(InvalidArgumentError)
    expect(() => literalOfType('10:00', 'Edm.Time', TZ, 'F')).toThrow(/not supported by the client/)
  })

  it('writes a fractional literal with no exponent, and keeps a Date literal’s milliseconds', () => {
    expect(literalOfType(1e-7, 'Edm.Double', TZ, 'F')).toBe('0.0000001')
    expect(literalOfType(1e21, 'Edm.Double', TZ, 'F')).toBe('1000000000000000000000')
    expect(literalOfType(new Date('2025-01-01T07:00:00.500Z'), 'Edm.DateTime', TZ, 'F')).toBe(
      "datetime'2025-01-01T10:00:00.500'",
    )
  })

  it('refuses OneCDateTime.toDate() in a fixed offset, as serverTimezone does', () => {
    expect(() => OneCDateTime.of(2026, 1, 1).toDate('+03:00')).toThrow(InvalidArgumentError)
  })

  it('puts the numbers outside the schema back in one pass, an untouched object kept', () => {
    const untouched = { a: { b: [1, 2] } }
    expect(plainJson(untouched)).toBe(untouched)
    expect(plainJson({ a: [{ x: new RawNumber('1.10', 1.1) }] })).toEqual({ a: [{ x: 1.1 }] })
  })
})

describe('fix-reading r-30062315', () => {
  const write = (v: unknown, type: string) => writeScalar(v, type, TZ, 'F')

  it('writes a fractional literal from a string with no exponent, digit for digit', () => {
    expect(literalOfType('1e-7', 'Edm.Double', TZ, 'F')).toBe('0.0000001')
    expect(literalOfType('-1.5E3', 'Edm.Decimal', TZ, 'F')).toBe('-1500')
    expect(literalOfType('12345678901234567.89e2', 'Edm.Double', TZ, 'F')).toBe('1234567890123456789')
  })

  it('refuses a decimal text JSON reads as no finite number', () => {
    expect(() => write('1e309', 'Edm.Double')).toThrow(InvalidArgumentError)
  })
})
