// packages/client/src/one-c-datetime.ts

import { assertServerTimezone } from './connection.js'
import { InvalidArgumentError } from './errors.js'
import { formatInZone, parseInZone } from './timezone.js'

/** The wire form of an `Edm.DateTime` 1С sends — whole seconds, no offset. */
const WIRE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/

/** The brand every `OneCDateTime` carries — one key for every copy of the library and every realm. */
const BRAND = Symbol.for('@1c-odata/client.OneCDateTime')

/** What `OneCDateTime`'s constructor takes — never reached from outside the module. */
const CREATE = Symbol('OneCDateTime.create')

/**
 * A 1С «Дата» (`Edm.DateTime`) — the time on the base's clocks, with no zone
 * and no instant of its own: what 1С stores and sends, `YYYY-MM-DDTHH:mm:ss`.
 * Read by the client for every `Edm.DateTime` field (the empty date
 * `0001-01-01T00:00:00` reads as `null`), accepted by writes and filters, and
 * serialized by `toJSON` in the wire form — no day shifted by a zone.
 *
 * A value the client read carries the client's `serverTimezone`
 * ({@link OneCDateTime.timeZone}), so {@link OneCDateTime.toDate} gives the
 * instant without an argument; one built by hand has none until given one.
 * Equality and order ({@link OneCDateTime.equals}, {@link OneCDateTime.compare})
 * read the clock alone, never the zone.
 *
 * There is no `valueOf`: `a < b` and `a > b` between two values compare their
 * {@link OneCDateTime.toString} — the wire form, ordered as the clock is — and
 * `a == b` compares references, as for any object; use `equals`.
 *
 * Precision is a second, as 1С's: the wire form has no fraction, and
 * {@link OneCDateTime.parse} refuses one.
 *
 * @public
 */
export class OneCDateTime {
  /** The year, 1–9999. */
  readonly year: number
  /** The month, 1–12. */
  readonly month: number
  /** The day of the month, 1–31. */
  readonly day: number
  /** The hour, 0–23. */
  readonly hour: number
  /** The minute, 0–59. */
  readonly minute: number
  /** The second, 0–59. */
  readonly second: number
  /**
   * The IANA zone of the base whose clock this is — the client's
   * `serverTimezone` for a value it read; `undefined` for one built by hand
   * without one.
   */
  readonly timeZone: string | undefined
  readonly #wire: string

  /** @internal — build one through {@link OneCDateTime.parse}, {@link OneCDateTime.of} or {@link OneCDateTime.fromDate}. */
  constructor(token: typeof CREATE, wire: string, parts: readonly number[], timeZone: string | undefined) {
    if (token !== CREATE) {
      throw new InvalidArgumentError('OneCDateTime is built by OneCDateTime.parse, .of or .fromDate', {
        argument: 'OneCDateTime',
      })
    }
    this.#wire = wire
    ;[this.year, this.month, this.day, this.hour, this.minute, this.second] = parts as [
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    this.timeZone = timeZone
    Object.defineProperty(this, BRAND, { value: true })
    Object.freeze(this)
  }

  /**
   * The value of the wire form `YYYY-MM-DDTHH:mm:ss` — a real calendar date
   * and time of day, years 0001–9999. `timeZone`, where given, is the zone
   * `toDate()` uses.
   *
   * @throws InvalidArgumentError — any other text (an offset, a fraction of a
   *   second, a space for the `T`), an impossible date (`2026-02-30`) or time
   *   (`24:00:00`), or a `timeZone` that is no IANA zone.
   */
  static parse(wire: string, timeZone?: string): OneCDateTime {
    const m = typeof wire === 'string' ? WIRE.exec(wire) : null
    if (m === null) {
      throw new InvalidArgumentError(
        `OneCDateTime.parse: ${typeof wire === 'string' ? JSON.stringify(wire.slice(0, 40)) : `a ${typeof wire}`} is no 1С date-time — expected YYYY-MM-DDTHH:mm:ss`,
        { argument: 'wire', received: wire },
      )
    }
    return OneCDateTime.#build(m.slice(1).map(Number), timeZone, 'wire')
  }

  /**
   * The value of the given clock — month 1–12, as 1С writes it.
   *
   * @throws InvalidArgumentError — a part that is not an integer in its range,
   *   or an impossible date.
   */
  static of(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): OneCDateTime {
    return OneCDateTime.#build([year, month, day, hour, minute, second], undefined, 'of')
  }

  /**
   * The clock of the base in `timeZone` at the instant `date` — the value a
   * write of that `Date` sends. Milliseconds are dropped: 1С's date holds whole
   * seconds.
   *
   * @throws InvalidArgumentError — an invalid `Date`, a zone that is no IANA
   *   zone, or a clock outside 0001–9999 there.
   */
  static fromDate(date: Date, timeZone: string): OneCDateTime {
    const wall = formatInZone(date, timeZone).slice(0, 19)
    return OneCDateTime.parse(wall, timeZone)
  }

  /** Whether `v` is a `OneCDateTime` — of any copy of the library and any realm. */
  static isOneCDateTime(v: unknown): v is OneCDateTime {
    return typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[BRAND] === true
  }

  /** `-1`, `0` or `1` as `a`'s clock is before, the same as or after `b`'s — the zone not read. For `sort`. */
  static compare(a: OneCDateTime, b: OneCDateTime): -1 | 0 | 1 {
    const x = a.toString()
    const y = b.toString()
    return x < y ? -1 : x > y ? 1 : 0
  }

  static #build(parts: number[], timeZone: string | undefined, argument: string): OneCDateTime {
    const [year, month, day, hour, minute, second] = parts as [number, number, number, number, number, number]
    const ok =
      parts.every(Number.isInteger) &&
      year >= 1 &&
      year <= 9999 &&
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= daysIn(year, month) &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59 &&
      second >= 0 &&
      second <= 59
    if (!ok) {
      throw new InvalidArgumentError(`OneCDateTime: no such date or time of day (${parts.join(', ')})`, {
        argument,
        received: parts,
      })
    }
    if (timeZone !== undefined) assertZone(timeZone)
    const p2 = (n: number) => String(n).padStart(2, '0')
    const wire = `${String(year).padStart(4, '0')}-${p2(month)}-${p2(day)}T${p2(hour)}:${p2(minute)}:${p2(second)}`
    return new OneCDateTime(CREATE, wire, parts, timeZone)
  }

  /** The date, `YYYY-MM-DD`. */
  get date(): string {
    return this.#wire.slice(0, 10)
  }

  /** The time of day, `HH:mm:ss`. */
  get time(): string {
    return this.#wire.slice(11)
  }

  /**
   * The instant this clock shows in `timeZone` — by default the value's own
   * ({@link OneCDateTime.timeZone}). A time a daylight-saving switch skips or
   * passes twice is placed as `parseInZone` places it by default: 1С stores the
   * clock without checking it.
   *
   * @throws InvalidArgumentError — no zone given and the value carries none (it
   *   was built by hand), or a zone that is no IANA zone.
   */
  toDate(timeZone: string | undefined = this.timeZone): Date {
    if (timeZone === undefined) {
      throw new InvalidArgumentError(
        'OneCDateTime.toDate: this value carries no zone (built by hand) — pass the IANA zone of the base',
        { argument: 'timeZone' },
      )
    }
    assertZone(timeZone)
    return parseInZone(this.#wire, timeZone)
  }

  /** Whether `other` shows the same clock — the zone not read. */
  equals(other: OneCDateTime): boolean {
    return OneCDateTime.isOneCDateTime(other) && other.toString() === this.#wire
  }

  /** The wire form, `YYYY-MM-DDTHH:mm:ss` — what 1С sends and takes. */
  toJSON(): string {
    return this.#wire
  }

  /** The wire form, `YYYY-MM-DDTHH:mm:ss`. */
  toString(): string {
    return this.#wire
  }

  /** How `console.log` / `util.inspect` show it. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `OneCDateTime(${this.#wire}${this.timeZone !== undefined ? `, ${this.timeZone}` : ''})`
  }
}

function daysIn(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0
}

/**
 * The zones already found to be IANA names — a reply's every date-time carries the client's zone, checked once
 * rather than per value (an `Intl.DateTimeFormat` built for each would cost seconds on a large page).
 */
const checkedZones = new Set<string>()

/** `zone` as `validateConnection` takes a `serverTimezone` — an IANA name, no fixed offset — or an `InvalidArgumentError`. */
function assertZone(zone: unknown): void {
  if (typeof zone === 'string' && checkedZones.has(zone)) return
  assertServerTimezone(zone, 'timeZone', 'OneCDateTime timeZone')
  // Bounded: the oldest zone checked makes room for a new one (a Set keeps insertion order).
  if (checkedZones.size >= 64) checkedZones.delete(checkedZones.values().next().value as string)
  checkedZones.add(zone)
}
