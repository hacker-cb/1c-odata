// #368 — OneCDateTime: the time on the base's clocks, no zone, no instant of its own.
import { inspect } from 'node:util'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { InvalidArgumentError } from '../../src/errors.js'
import { OneCDateTime } from '../../src/one-c-datetime.js'

describe('OneCDateTime', () => {
  it('parses the wire form and keeps it', () => {
    const v = OneCDateTime.parse('2026-03-29T02:30:00')
    expect([v.year, v.month, v.day, v.hour, v.minute, v.second]).toEqual([2026, 3, 29, 2, 30, 0])
    expect(v.date).toBe('2026-03-29')
    expect(v.time).toBe('02:30:00')
    expect(v.toString()).toBe('2026-03-29T02:30:00')
    expect(JSON.stringify({ d: v })).toBe('{"d":"2026-03-29T02:30:00"}')
    expect(v.timeZone).toBeUndefined()
    expect(Object.isFrozen(v)).toBe(true)
  })

  it('accepts the empty date of 1С as a value', () => {
    expect(OneCDateTime.parse('0001-01-01T00:00:00').year).toBe(1)
  })

  it.each([
    ['2026-01-01T00:00:00.123'],
    ['2026-01-01T00:00:00Z'],
    ['2026-01-01T00:00:00+03:00'],
    ['2026-01-01 00:00:00'],
    ['2026-01-01T00:00'],
    ['2026-02-30T00:00:00'],
    ['2025-02-29T00:00:00'],
    ['2026-01-01T24:00:00'],
    ['0000-01-01T00:00:00'],
    [''],
  ])('refuses %j', (wire) => {
    expect(() => OneCDateTime.parse(wire)).toThrow(InvalidArgumentError)
  })

  it('takes Feb 29 of a leap year, 2000 and 0400 included', () => {
    expect(OneCDateTime.parse('2024-02-29T00:00:00').day).toBe(29)
    expect(OneCDateTime.parse('2000-02-29T00:00:00').day).toBe(29)
    expect(() => OneCDateTime.parse('1900-02-29T00:00:00')).toThrow(InvalidArgumentError)
  })

  it('refuses a non-string', () => {
    expect(() => OneCDateTime.parse(5 as never)).toThrow(/a number is no 1С date-time/)
  })

  it('builds from parts, month 1-12', () => {
    expect(OneCDateTime.of(2026, 1, 2, 3, 4, 5).toString()).toBe('2026-01-02T03:04:05')
    expect(OneCDateTime.of(999, 12, 31).toString()).toBe('0999-12-31T00:00:00')
    expect(() => OneCDateTime.of(2026, 13, 1)).toThrow(InvalidArgumentError)
    expect(() => OneCDateTime.of(2026, 1, 1.5)).toThrow(InvalidArgumentError)
  })

  it('builds from a Date in a zone, dropping milliseconds', () => {
    const v = OneCDateTime.fromDate(new Date('2026-01-01T21:30:15.999Z'), 'Europe/Moscow')
    expect(v.toString()).toBe('2026-01-02T00:30:15')
    expect(v.timeZone).toBe('Europe/Moscow')
    expect(v.toDate().toISOString()).toBe('2026-01-01T21:30:15.000Z')
  })

  it('gives the instant in its own zone, or the one passed', () => {
    const v = OneCDateTime.parse('2026-01-01T00:00:00', 'Europe/Moscow')
    expect(v.toDate().toISOString()).toBe('2025-12-31T21:00:00.000Z')
    expect(v.toDate('UTC').toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })

  it('places a time a daylight-saving switch skips as parseInZone does', () => {
    // Europe/Berlin skips 02:00–03:00 on 2026-03-29.
    expect(OneCDateTime.parse('2026-03-29T02:30:00').toDate('Europe/Berlin').toISOString()).toBe(
      '2026-03-29T01:30:00.000Z',
    )
  })

  it('refuses toDate() with no zone at all', () => {
    expect(() => OneCDateTime.of(2026, 1, 1).toDate()).toThrow(/carries no zone/)
  })

  it('refuses a zone that is no IANA zone', () => {
    expect(() => OneCDateTime.parse('2026-01-01T00:00:00', 'Mars/Phobos')).toThrow(InvalidArgumentError)
    expect(() => OneCDateTime.parse('2026-01-01T00:00:00', '+03:00')).toThrow(InvalidArgumentError)
  })

  it('compares and equals by the clock alone', () => {
    const a = OneCDateTime.parse('2026-01-01T00:00:00', 'Europe/Moscow')
    const b = OneCDateTime.parse('2026-01-01T00:00:00', 'UTC')
    const c = OneCDateTime.parse('2026-01-02T00:00:00')
    expect(a.equals(b)).toBe(true)
    expect(a.equals(c)).toBe(false)
    expect(OneCDateTime.compare(a, c)).toBe(-1)
    expect(OneCDateTime.compare(c, a)).toBe(1)
    expect(OneCDateTime.compare(a, b)).toBe(0)
    expect([c, a].sort(OneCDateTime.compare)).toEqual([a, c])
    // No valueOf: `<` compares the wire forms, ordered as the clock is; `==` compares references.
    expect(a < c).toBe(true)
    // biome-ignore lint/suspicious/noDoubleEquals: `==` between two values is the point — references, not clocks
    expect(a == b).toBe(false)
  })

  it('tells its own kind, across realms of one library', () => {
    expect(OneCDateTime.isOneCDateTime(OneCDateTime.of(2026, 1, 1))).toBe(true)
    expect(OneCDateTime.isOneCDateTime(new Date())).toBe(false)
    expect(OneCDateTime.isOneCDateTime('2026-01-01T00:00:00')).toBe(false)
    const foreign = runInNewContext(`({ [Symbol.for('@1c-odata/client.OneCDateTime')]: true })`)
    expect(OneCDateTime.isOneCDateTime(foreign)).toBe(true)
  })

  it('is built only by its factories', () => {
    expect(() => new (OneCDateTime as never as new () => unknown)()).toThrow(InvalidArgumentError)
  })

  it('shows itself to inspect', () => {
    expect(inspect(OneCDateTime.parse('2026-01-01T00:00:00', 'UTC'))).toBe('OneCDateTime(2026-01-01T00:00:00, UTC)')
  })
})
