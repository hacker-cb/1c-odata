// #389 — the value of a composite-type field (`<P>`, `Edm.String` in the EDMX, beside its dispatch property
// `<P>_Type`, docs 17.4 "Type") is read and written by the type its row names in `<P>_Type`: 1С's explicit statement
// of the value's type, never a guess from the value. 1С sends the value "as a string" (docs 17.4, the type table;
// Nexus measured `tvip-trade`: 1200 rows with `Значение_Type = Edm.Boolean`, the value a JSON string `"true"`).
import {
  BasicAuth,
  InvalidArgumentError,
  type MetadataIndex,
  ODataV3Client,
  OneCDateTime,
  ParseError,
} from '@1c-odata/client'
import { describe, expect, it, vi } from 'vitest'
import type { DataShape } from '../../src/connection.js'
import { SchemaGapError } from '../../src/errors.js'
import { parseV3Collection } from '../../src/parser.js'
import { wireSelect } from '../../src/read-format.js'
import { formatKey } from '../../src/url-builder.js'
import { transformToWire } from '../../src/write-transform.js'
import { testIndex } from '../fixtures/schema.js'

const TZ = 'Europe/Moscow'
const G = '1b949f04-b71e-11ec-abb9-00155df1a804'

const base = testIndex({
  sets: {
    Catalog_X: { Ref_Key: { type: 'Edm.Guid', nullable: false }, Description: 'Edm.String' },
    Catalog_X_Реквизиты: {
      properties: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Значение: 'Edm.String',
        Значение_Type: 'Edm.String',
      },
    },
    InformationRegister_R: {
      properties: { Измерение: 'Edm.String', Измерение_Type: 'Edm.String', Ресурс: 'Edm.Double' },
      key: ['Измерение', 'Измерение_Type'],
    },
  },
})
const index: MetadataIndex = {
  ...base,
  enums: { Enum_Цвета: { underlyingType: 'Edm.Int32', members: [{ name: 'Красный' }, { name: 'Синий' }] } },
}

/** `Значение` as read from a reply of one row naming `type` in `Значение_Type` (none where `undefined`). */
function read(value: unknown, type?: string, shape?: DataShape): unknown {
  const row: Record<string, unknown> = { Ref_Key: G, Значение: value }
  if (type !== undefined) row.Значение_Type = type
  const body = JSON.stringify({ value: [row] })
  const r = parseV3Collection<{ Значение: unknown }>(body, {
    serverTimezone: TZ,
    typeHint: 'Catalog_X_Реквизиты',
    metadataIndex: index,
    ...(shape !== undefined ? { shape } : {}),
  })
  return r.value[0]?.Значение
}

/** The error reading `value` under `type` ends in — never a value. */
function readError(value: unknown, type: string, shape?: DataShape): unknown {
  try {
    read(value, type, shape)
  } catch (e) {
    return e
  }
  throw new Error('read succeeded')
}

describe('reading a composite value by <P>_Type (#389)', () => {
  it.each([
    ['Edm.Boolean', 'true', true],
    ['Edm.Boolean', 'false', false],
    ['Edm.Boolean', true, true],
    ['Edm.Int16', '-12', -12],
    ['Edm.Int32', '123', 123],
    ['Edm.Int32', 123, 123],
    ['Edm.Int64', '9007199254740991', 9007199254740991],
    ['Edm.Double', '123.45', 123.45],
    ['Edm.Double', 1.1, 1.1],
    ['Edm.Double', '1E2', 100],
    ['Edm.Decimal', '1.50', 1.5],
    ['Edm.Decimal', 2.5, 2.5],
    ['Edm.String', 'текст', 'текст'],
    ['Edm.Guid', G, G],
  ])('%s: %j → %j', (type, value, expected) => {
    expect(read(value, type)).toStrictEqual(expected)
  })

  it('Edm.DateTime: a OneCDateTime, the empty date null', () => {
    const d = read('2026-01-15T10:30:00', 'Edm.DateTime')
    expect(OneCDateTime.isOneCDateTime(d)).toBe(true)
    expect(String(d)).toBe('2026-01-15T10:30:00')
    expect(read('0001-01-01T00:00:00', 'Edm.DateTime')).toBeNull()
  })

  it('int64Mode and decimalMode apply as to a field of that type', () => {
    expect(read('9223372036854775807', 'Edm.Int64', { int64Mode: 'bigint' })).toBe(9223372036854775807n)
    expect(read('9223372036854775807', 'Edm.Int64', { int64Mode: 'string' })).toBe('9223372036854775807')
    expect(read('123.450', 'Edm.Double', { decimalMode: 'string' })).toBe('123.450')
  })

  it.each([
    ['Edm.Boolean', 'abc'],
    ['Edm.Boolean', 1],
    ['Edm.Int32', '1.5'],
    ['Edm.Int32', '99999999999'],
    ['Edm.Int16', 'x'],
    ['Edm.Double', 'abc'],
    ['Edm.DateTime', 'вчера'],
    ['Edm.Guid', 'not-a-guid'],
    ['Edm.String', 5],
  ])('%s: %j does not read by it — a ParseError naming field and type, no schema gap', (type, value) => {
    const e = readError(value, type)
    expect(e).toBeInstanceOf(ParseError)
    expect(e).not.toBeInstanceOf(SchemaGapError)
    expect((e as Error).message).toContain('value[0].Значение')
    expect((e as Error).message).toContain(type)
    expect((e as Error).message).toContain('Значение_Type')
  })

  it('a fraction a number does not hold: a ParseError advising decimalMode', () => {
    const e = readError('12345678901234567.89', 'Edm.Double')
    expect(e).not.toBeInstanceOf(SchemaGapError)
    expect((e as Error).message).toContain("decimalMode 'string'")
  })

  it.each(['Edm.Binary', 'Edm.Stream', 'Edm.Foo'])('%s is a type outside the contract: a ParseError', (type) => {
    const e = readError('x', type)
    expect(e).toBeInstanceOf(ParseError)
    expect(e).not.toBeInstanceOf(SchemaGapError)
    expect((e as Error).message).toContain('not supported')
  })

  it('a reference to an entity of the index: its GUID, checked', () => {
    expect(read(G, 'StandardODATA.Catalog_X')).toBe(G)
    const e = readError('Ссылка', 'StandardODATA.Catalog_X')
    expect(e).toBeInstanceOf(ParseError)
    expect(e).not.toBeInstanceOf(SchemaGapError)
    expect((e as Error).message).toContain('Edm.Guid')
  })

  it('a reference to a type the index does not hold: as the EDMX declares the field, unconverted', () => {
    expect(read(G, 'StandardODATA.Catalog_НеОпубликован')).toBe(G)
    expect(read('что угодно', 'StandardODATA.Catalog_НеОпубликован')).toBe('что угодно')
  })

  it('an enumeration of the index: its member’s name', () => {
    expect(read('Красный', 'StandardODATA.Enum_Цвета')).toBe('Красный')
    expect(readError(1, 'StandardODATA.Enum_Цвета')).toBeInstanceOf(ParseError)
  })

  it('StandardODATA.Undefined: null, whatever the value', () => {
    expect(read('', 'StandardODATA.Undefined')).toBeNull()
    expect(read('мусор', 'StandardODATA.Undefined')).toBeNull()
  })

  it('no <P>_Type in the row: read as the EDMX declares it, Edm.String', () => {
    expect(read('true')).toBe('true')
    expect(read('true', null as never)).toBe('true')
  })

  it('a collection named in <P>_Type is no single value’s type: the string as declared', () => {
    expect(read('текст', 'Collection(StandardODATA.Catalog_X)')).toBe('текст')
  })

  it('a $select naming <P> brings its <P>_Type (#389)', () => {
    expect(wireSelect(index, index.schemas.Catalog_X_Реквизиты as never, ['Значение'])).toEqual([
      'Значение',
      'Значение_Type',
    ])
  })

  it('null is null whatever the type', () => {
    expect(read(null, 'Edm.Boolean')).toBeNull()
    expect(read(null, 'StandardODATA.Catalog_X')).toBeNull()
  })

  it('<P>_Type itself stays the string 1С sent', () => {
    const body = JSON.stringify({ value: [{ Ref_Key: G, Значение: 'true', Значение_Type: 'Edm.Boolean' }] })
    const r = parseV3Collection<Record<string, unknown>>(body, {
      serverTimezone: TZ,
      typeHint: 'Catalog_X_Реквизиты',
      metadataIndex: index,
    })
    expect(r.value[0]).toEqual({ Ref_Key: G, Значение: true, Значение_Type: 'Edm.Boolean' })
  })

  it('a client reading the reply hands out the typed value', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ value: [{ Ref_Key: G, Значение: '42', Значение_Type: 'Edm.Int32' }] }), {
          headers: { 'content-type': 'application/json' },
        }),
    )
    const client = new ODataV3Client({
      baseUrl: 'http://1c.test/odata/standard.odata',
      auth: BasicAuth({ username: 'u', password: 'p' }),
      serverTimezone: TZ,
      metadataIndex: index,
      fetch,
    })
    const r = await client.query('Catalog_X_Реквизиты').get()
    expect(r.value[0]).toMatchObject({ Значение: 42 })
  })
})

/** `Значение` of a body as it goes to 1С. */
function write(body: Record<string, unknown>): unknown {
  return transformToWire(body, index.schemas.Catalog_X_Реквизиты as never, TZ, index).Значение
}

describe('writing a composite value by the <P>_Type of the same body (#389)', () => {
  it.each([
    [true, 'Edm.Boolean', 'true'],
    ['false', 'Edm.Boolean', 'false'],
    [5, 'Edm.Int32', '5'],
    ['5', 'Edm.Int32', '5'],
    [9007199254740993n, 'Edm.Int64', '9007199254740993'],
    [123.45, 'Edm.Double', '123.45'],
    [1e-7, 'Edm.Double', '0.0000001'],
    ['1e5', 'Edm.Double', '100000'],
    ['1.50', 'Edm.Decimal', '1.50'],
    [OneCDateTime.parse('2026-01-15T10:30:00'), 'Edm.DateTime', '2026-01-15T10:30:00'],
    ['2026-01-15T10:30:00', 'Edm.DateTime', '2026-01-15T10:30:00'],
    ['текст', 'Edm.String', 'текст'],
    [G, 'StandardODATA.Catalog_X', G],
    ['Красный', 'StandardODATA.Enum_Цвета', 'Красный'],
    [null, 'Edm.Boolean', null],
    [null, 'Edm.DateTime', '0001-01-01T00:00:00'],
    [null, 'StandardODATA.Undefined', ''],
    [new Date('2026-01-15T07:30:00Z'), 'Edm.DateTime', '2026-01-15T10:30:00'],
  ])('%s under %s → %s', (value, type, expected) => {
    expect(write({ Значение: value, Значение_Type: type })).toStrictEqual(expected)
  })

  it('the type is read wherever it stands in the body', () => {
    expect(write({ Значение_Type: 'Edm.Boolean', Значение: true })).toBe('true')
  })

  it('a value its type does not take: an InvalidArgumentError naming the field', () => {
    for (const [value, type] of [
      ['abc', 'Edm.Boolean'],
      [1.5, 'Edm.Int32'],
      [Number.NaN, 'Edm.Double'],
      ['вчера', 'Edm.DateTime'],
    ] as const) {
      expect(() => write({ Значение: value, Значение_Type: type })).toThrow(InvalidArgumentError)
    }
  })

  it('no <P>_Type in the body: a string goes as it is, anything else is refused', () => {
    expect(write({ Значение: 'как есть' })).toBe('как есть')
    let e: unknown
    try {
      write({ Значение: true })
    } catch (err) {
      e = err
    }
    expect(e).toBeInstanceOf(InvalidArgumentError)
    expect((e as InvalidArgumentError).argument).toBe('Значение')
    expect((e as Error).message).toContain('Значение_Type')
  })

  it('a reference or Undefined takes a string', () => {
    expect(() => write({ Значение: 1, Значение_Type: 'StandardODATA.Catalog_X' })).toThrow(InvalidArgumentError)
    expect(write({ Значение: '', Значение_Type: 'StandardODATA.Undefined' })).toBe('')
  })

  it.each(['Edm.Binary', 'Edm.Foo'])('%s is refused', (type) => {
    expect(() => write({ Значение: 'x', Значение_Type: type })).toThrow(/not supported/)
  })

  it('a reference of an entity type the index holds takes a GUID', () => {
    expect(() => write({ Значение: 'не GUID', Значение_Type: 'StandardODATA.Catalog_X' })).toThrow(InvalidArgumentError)
    expect(write({ Значение: 'любая', Значение_Type: 'StandardODATA.Catalog_НеОпубликован' })).toBe('любая')
  })

  it('only a <P>_Type the body sends counts: a non-enumerable one does not', () => {
    const body = Object.defineProperty({ Значение: true }, 'Значение_Type', { value: 'Edm.Boolean', enumerable: false })
    expect(() => write(body)).toThrow(InvalidArgumentError)
  })

  it('the empty date and Undefined read as null go back as 1С sent them', () => {
    const empty = read('0001-01-01T00:00:00', 'Edm.DateTime')
    expect(write({ Значение: empty, Значение_Type: 'Edm.DateTime' })).toBe('0001-01-01T00:00:00')
    const undef = read('', 'StandardODATA.Undefined')
    expect(write({ Значение: undef, Значение_Type: 'StandardODATA.Undefined' })).toBe('')
  })

  it('a row read back is written as it was read', () => {
    const value = read('2026-01-15T10:30:00', 'Edm.DateTime')
    expect(write({ Значение: value, Значение_Type: 'Edm.DateTime' })).toBe('2026-01-15T10:30:00')
  })
})

describe('Copilot review of #398', () => {
  it('a typed value whose text passes the field’s maxLength is refused', () => {
    const idx = testIndex({
      sets: {
        Catalog_Y: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            Значение: { type: 'Edm.String', maxLength: 3 },
            Значение_Type: 'Edm.String',
          },
        },
      },
    })
    expect(() =>
      transformToWire({ Значение: true, Значение_Type: 'Edm.Boolean' }, idx.schemas.Catalog_Y as never, TZ, idx),
    ).toThrow(/longer than the 3 characters/)
  })

  it('the <P>_Type a body is written by is the one it sends — read once', () => {
    let reads = 0
    const body = {
      Значение: true,
      get Значение_Type(): string {
        return reads++ === 0 ? 'Edm.Boolean' : 'Edm.Int32'
      },
    }
    const out = transformToWire(body, index.schemas.Catalog_X_Реквизиты as never, TZ, index)
    expect(out).toEqual({ Значение: 'true', Значение_Type: 'Edm.Boolean' })
    expect(reads).toBe(1)
  })

  it('a key is dispatched by the <P>_Type it sends, a non-enumerable one ignored', () => {
    const keySchema = index.schemas.InformationRegister_R as never
    const key = Object.defineProperty({ Измерение: true }, 'Измерение_Type', {
      value: 'Edm.Boolean',
      enumerable: false,
    })
    expect(() => formatKey(key as never, TZ, keySchema)).toThrow(InvalidArgumentError)
  })

  it('create(): the key of a reply that fails to read is taken by its <P>_Type — written, with its entityKey', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ Измерение: true, Измерение_Type: 'Edm.Boolean', Ресурс: 'не число' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const client = new ODataV3Client({
      baseUrl: 'http://1c.test/odata/standard.odata',
      auth: BasicAuth({ username: 'u', password: 'p' }),
      serverTimezone: TZ,
      metadataIndex: index,
      fetch,
    })
    const e = await client
      .entity('InformationRegister_R')
      .create({ Измерение: true, Измерение_Type: 'Edm.Boolean', Ресурс: 1 })
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(ParseError)
    expect((e as ParseError).written).toBe(true)
    expect((e as ParseError).entityKey).toEqual({ Измерение: true, Измерение_Type: 'Edm.Boolean' })
  })
})

describe('a composite field of an entity key (#389)', () => {
  const keySchema = index.schemas.InformationRegister_R as never

  it('a typed value is keyed as its text by the key’s <P>_Type', () => {
    expect(formatKey({ Измерение: true, Измерение_Type: 'Edm.Boolean' }, TZ, keySchema)).toBe(
      "Измерение='true',Измерение_Type='Edm.Boolean'",
    )
    expect(formatKey({ Измерение: 1.5, Измерение_Type: 'Edm.Double' }, TZ, keySchema)).toBe(
      "Измерение='1.5',Измерение_Type='Edm.Double'",
    )
  })

  it('a string goes as before', () => {
    expect(formatKey({ Измерение: G, Измерение_Type: 'StandardODATA.Catalog_X' }, TZ, keySchema)).toBe(
      `Измерение='${G}',Измерение_Type='StandardODATA.Catalog_X'`,
    )
  })

  it('a string its <P>_Type does not take is refused', () => {
    expect(() => formatKey({ Измерение: 'abc', Измерение_Type: 'Edm.Boolean' }, TZ, keySchema)).toThrow(
      InvalidArgumentError,
    )
  })

  it('Undefined and the empty date, read as null, key as 1С sent them', () => {
    expect(formatKey({ Измерение: null, Измерение_Type: 'StandardODATA.Undefined' }, TZ, keySchema)).toBe(
      "Измерение='',Измерение_Type='StandardODATA.Undefined'",
    )
    expect(formatKey({ Измерение: null, Измерение_Type: 'Edm.DateTime' }, TZ, keySchema)).toBe(
      "Измерение='0001-01-01T00%3A00%3A00',Измерение_Type='Edm.DateTime'",
    )
  })

  it('a typed value with no <P>_Type in the key is refused', () => {
    expect(() => formatKey({ Измерение: true }, TZ, keySchema)).toThrow(InvalidArgumentError)
  })
})
