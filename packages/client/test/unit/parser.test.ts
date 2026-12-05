import { ONEC_EMPTY_DATE, OneCDateTime } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { ParseError } from '../../src/errors.js'
import { parseV3Collection, parseV3Count, parseV3Single } from '../../src/parser.js'
import { parseInZone } from '../../src/timezone.js'
import type { MetadataIndex } from '../../src/validate.js'
import { testIndex } from '../fixtures/schema.js'

const TZ = 'Europe/Moscow'

/** The schema the generic parser tests read by — 0.14 reads every reply by one (#367). */
const GENERIC: MetadataIndex = testIndex({
  sets: {
    Catalog_X: {
      properties: {
        Ref_Key: 'Edm.Guid',
        Code: 'Edm.String',
        СрокДоставки: 'Edm.DateTime',
        ДатаПлатежа: 'Edm.DateTime',
        D: 'Edm.DateTime',
      },
      navigation: { Владелец: 'Catalog_X' },
    },
  },
})
const P = { serverTimezone: TZ, metadataIndex: GENERIC, typeHint: 'Catalog_X' }

/** A reply departing from its schema — a `SchemaGapError`: a ParseError naming the fields, for the client to settle (#370). */
const schemaGap = (message: string) => expect.objectContaining({ name: 'ParseError', message })

/** GUIDs for the keys of the rows below — an Edm.Guid is checked by its form (#368). */
const GA = '00000000-0000-0000-0000-00000000000a'
const GB = '00000000-0000-0000-0000-00000000000b'
const GG = '00000000-0000-0000-0000-000000000001'
const GK = '00000000-0000-0000-0000-00000000000c'
const GO = '00000000-0000-0000-0000-00000000000d'

describe('V3 parser', () => {
  it('parseV3Collection extracts value array', () => {
    const body = JSON.stringify({
      'odata.metadata': 'http://x/$metadata#Catalog_X',
      value: [
        { Ref_Key: GA, Code: '1' },
        { Ref_Key: GB, Code: '2' },
      ],
    })
    const r = parseV3Collection<{ Ref_Key: string; Code: string }>(body, P)
    expect(r.value).toHaveLength(2)
    expect(r.value[0]?.Code).toBe('1')
    expect(r.odataMetadata).toContain('Catalog_X')
  })

  it.each(['[]', '[{"Ref_Key":"g"}]'])('parseV3Single refuses an array at the root (%s)', (body) => {
    expect(() => parseV3Single(body, P)).toThrow(ParseError)
    expect(() => parseV3Single(body, P)).toThrow('Expected object at root')
  })

  it('drops every <Nav>@navigationLinkUrl — a row, a single entity, an expanded entity (#289)', () => {
    const link = { 'Владелец@navigationLinkUrl': "Catalog_X(guid'g')/Владелец" }
    const r = parseV3Collection<Record<string, unknown>>(
      JSON.stringify({ value: [{ Ref_Key: GA, ...link, Владелец: { Ref_Key: GB, ...link } }] }),
      P,
    )
    expect(r.value).toEqual([{ Ref_Key: GA, Владелец: { Ref_Key: GB } }])
    expect(parseV3Single(JSON.stringify({ 'odata.metadata': 'm', Ref_Key: GA, ...link }), P)).toEqual({ Ref_Key: GA })
  })

  it('parseV3Collection converts string odata.count → number', () => {
    const body = JSON.stringify({
      'odata.metadata': 'http://x/$metadata#Catalog_X',
      'odata.count': '8',
      value: [],
    })
    const r = parseV3Collection(body, P)
    expect(r.count).toBe(8)
    expect(typeof r.count).toBe('number')
  })

  it('parseV3Collection maps empty datetime "0001-01-01..." to null unconditionally', () => {
    const body = JSON.stringify({
      value: [{ Ref_Key: GA, СрокДоставки: '0001-01-01T00:00:00', ДатаПлатежа: '2025-03-15T00:00:00' }],
    })
    const r = parseV3Collection<{
      Ref_Key: string
      СрокДоставки: OneCDateTime | null
      ДатаПлатежа: OneCDateTime | null
    }>(body, P)
    expect(r.value[0]?.СрокДоставки).toBeNull()
    expect(OneCDateTime.isOneCDateTime(r.value[0]?.ДатаПлатежа)).toBe(true)
  })

  it('parseV3Collection reads a date-time as a OneCDateTime — the clock as sent, the instant via parseInZone', () => {
    const input = '2025-03-15T00:00:00'
    const body = JSON.stringify({ value: [{ ДатаПлатежа: input }] })
    const r = parseV3Collection<{ ДатаПлатежа: OneCDateTime }>(body, P)
    const d = r.value[0]?.ДатаПлатежа as OneCDateTime
    expect(d.toString()).toBe(input)
    expect(d.timeZone).toBe(TZ)
    expect(d.toDate()).toEqual(parseInZone(input, TZ))
  })

  it('parseV3Single returns single entity (no value wrapper)', () => {
    const body = JSON.stringify({
      'odata.metadata': 'http://x/$metadata#Catalog_X/@Element',
      Ref_Key: GA,
      Code: 'V1',
    })
    const r = parseV3Single<{ Ref_Key: string; Code: string }>(body, P)
    expect(r.Ref_Key).toBe(GA)
    expect(r.Code).toBe('V1')
  })

  it('parseV3Count handles plain integer body', () => {
    expect(parseV3Count('10715')).toBe(10715)
  })

  it(`parseV3Count handles BOM-prefixed body`, () => {
    expect(parseV3Count('﻿10715')).toBe(10715)
  })

  it('parseV3Count takes surrounding whitespace and zero (#218)', () => {
    expect(parseV3Count(' 42\r\n')).toBe(42)
    expect(parseV3Count('0')).toBe(0)
  })

  it.each([['12oops'], ['12 13'], ['1.5'], ['-1'], ['+1'], ['1e3'], ['0x10'], [''], ['n/a'], ['9007199254740993']])(
    'parseV3Count refuses %j instead of reading a count off it (#218)',
    (body) => {
      let caught: unknown
      try {
        parseV3Count(body)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ParseError)
      expect((caught as ParseError).message).toMatch(/non-negative integer row count in \/\$count/)
    },
  )

  it.each([[' 8\r\n'], ['\uFEFF8'], [8]])('parseV3Collection reads an odata.count of %j as 8', (count) => {
    const body = JSON.stringify({ 'odata.metadata': 'http://x/$metadata#Catalog_X', 'odata.count': count, value: [] })
    expect(parseV3Collection(body, P).count).toBe(8)
  })

  it('parseV3Collection leaves count undefined where odata.count is absent', () => {
    const body = JSON.stringify({ 'odata.metadata': 'http://x/$metadata#Catalog_X', value: [] })
    expect(parseV3Collection(body, P).count).toBeUndefined()
  })

  it.each([['8oops'], ['-1'], ['1.5'], [''], [-1], [1.5], [null], [true]])(
    'parseV3Collection refuses an odata.count of %j (#218)',
    (count) => {
      const body = JSON.stringify({ 'odata.metadata': 'http://x/$metadata#Catalog_X', 'odata.count': count, value: [] })
      expect(() => parseV3Collection(body, P)).toThrow(/non-negative integer row count in odata\.count/)
    },
  )

  it.each([
    [{ toString: null }, 'an object'],
    [[1], 'an array'],
    [-1, 'number -1'],
    [null, 'null'],
  ])('parseV3Collection refuses an odata.count of %j with a ParseError naming its kind', (count, shown) => {
    const body = JSON.stringify({ 'odata.count': count, value: [] })
    expect(() => parseV3Collection(body, P)).toThrow(
      new ParseError(`Expected a non-negative integer row count in odata.count, got: ${shown}`),
    )
  })

  it(`ONEC_EMPTY_DATE constant matches default`, () => {
    expect(ONEC_EMPTY_DATE).toBe('0001-01-01T00:00:00')
  })
})

describe('schema-aware parsing', () => {
  const metadataIndex: MetadataIndex = {
    schemaNamespace: 'StandardODATA',
    schemas: {
      Catalog_X: {
        properties: {
          Ref_Key: { type: 'Edm.Guid', nullable: false },
          LineNumber: { type: 'Edm.Int64', nullable: false },
          Recorder: { type: 'Edm.String', nullable: false },
          Recorder_Type: { type: 'Edm.String', nullable: false },
          File: { type: 'Edm.Stream', nullable: true },
          File_Base64Data: { type: 'Edm.Binary', nullable: true },
          File_Type: { type: 'Edm.String', nullable: true },
        },
        valueStorages: ['File'],
      },
    },
    entitySetToType: { Catalog_X: 'Catalog_X' },
  }

  it('converts Edm.Int64 to bigint when shape.int64Mode=bigint', () => {
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      LineNumber: '1234567890',
      Recorder: 'guid2',
      Recorder_Type: 'StandardODATA.Document_X',
    })
    const r = parseV3Single<{ LineNumber: bigint }>(body, {
      serverTimezone: 'UTC',
      typeHint: 'Catalog_X',
      metadataIndex,
      shape: { int64Mode: 'bigint' },
    })
    expect(r.LineNumber).toBe(1234567890n)
  })

  it('Edm.Int64 defaults to number when no shape supplied (matches DataShape JSDoc default)', () => {
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      LineNumber: '42',
      Recorder: 'guid2',
      Recorder_Type: 'StandardODATA.Document_X',
    })
    // No `shape` given — exercises the "no DataShape was set anywhere" path (the index holds none).
    const r = parseV3Single<{ LineNumber: number }>(body, {
      serverTimezone: 'UTC',
      typeHint: 'Catalog_X',
      metadataIndex,
    })
    expect(r.LineNumber).toBe(42)
    expect(typeof r.LineNumber).toBe('number')
  })

  it('Edm.Int64 stays wire string when shape.int64Mode=string is explicit', () => {
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      LineNumber: '1234567890',
      Recorder: 'guid2',
      Recorder_Type: 'StandardODATA.Document_X',
    })
    const r = parseV3Single<{ LineNumber: string }>(body, {
      serverTimezone: 'UTC',
      typeHint: 'Catalog_X',
      metadataIndex,
      shape: { int64Mode: 'string' },
    })
    expect(r.LineNumber).toBe('1234567890')
  })

  describe('Edm.Int64 that is no decimal integer (#276)', () => {
    const single = (lineNumber: unknown, int64Mode: 'number' | 'bigint' | 'string') =>
      parseV3Single<{ LineNumber: unknown }>(JSON.stringify({ Ref_Key: GG, LineNumber: lineNumber }), {
        serverTimezone: 'UTC',
        typeHint: 'Catalog_X',
        metadataIndex,
        shape: { int64Mode },
      })

    const bad = ['12x', '1.5', '', ' 12', '12 ', '0x1f', '0b101', '+5', '1e3', '--1', '-']

    // Every mode: `'string'` gives exactly the wire text of an Edm.Int64 — no text that is none (#368).
    it.each(bad.flatMap((v) => (['number', 'bigint', 'string'] as const).map((mode) => [mode, v] as const)))(
      'int64Mode %s: %j is a ParseError naming the field and the value',
      (mode, v) => {
        let caught: unknown
        try {
          single(v, mode)
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(ParseError)
        expect((caught as Error).message).toBe(
          `Edm.Int64 field LineNumber: expected a 64-bit integer string, a safe integer or null, got string ${JSON.stringify(v)}`,
        )
      },
    )

    it('int64Mode string: exactly the wire text — a sign and leading zeros kept, never normalized (#368)', () => {
      expect(single('-0042', 'string').LineNumber).toBe('-0042')
      expect(single('9223372036854775807', 'string').LineNumber).toBe('9223372036854775807')
    })

    it('int64Mode number: past ±(2^53 − 1) a ParseError, never a rounded number (#368)', () => {
      expect(single('9007199254740991', 'number').LineNumber).toBe(9007199254740991)
      expect(single('-9007199254740991', 'number').LineNumber).toBe(-9007199254740991)
      for (const v of ['9007199254740992', '-9007199254740992', '9223372036854775807']) {
        expect(() => single(v, 'number')).toThrow(
          new ParseError(
            `Edm.Int64 field LineNumber: ${v} is past ±(2^53 − 1), which a number does not hold exactly — read it with int64Mode 'bigint' or 'string'`,
          ),
        )
        expect(single(v, 'bigint').LineNumber).toBe(BigInt(v))
      }
    })

    it('a negative or zero-padded integer still converts in both modes', () => {
      expect(single('-42', 'number').LineNumber).toBe(-42)
      expect(single('-42', 'bigint').LineNumber).toBe(-42n)
      expect(single('007', 'number').LineNumber).toBe(7)
      expect(single('0000000000000000000000001', 'bigint').LineNumber).toBe(1n)
      expect(single(`-${'0'.repeat(40)}9223372036854775808`, 'bigint').LineNumber).toBe(-9223372036854775808n)
    })

    it('`-0` reads as 0 in number mode, as it reads as 0n in bigint mode', () => {
      expect(Object.is(single('-0', 'number').LineNumber, 0)).toBe(true)
      expect(single('-0', 'bigint').LineNumber).toBe(0n)
    })

    it('null stays null in both modes', () => {
      expect(single(null, 'number').LineNumber).toBeNull()
      expect(single(null, 'bigint').LineNumber).toBeNull()
    })

    it('the signed 64-bit bounds convert; one past either is a ParseError', () => {
      expect(single('9223372036854775807', 'bigint').LineNumber).toBe(9223372036854775807n)
      expect(single('-9223372036854775808', 'bigint').LineNumber).toBe(-9223372036854775808n)
      for (const mode of ['number', 'bigint'] as const) {
        for (const v of ['9223372036854775808', '-9223372036854775809', '9'.repeat(309), `1${'0'.repeat(19)}`]) {
          expect(() => single(v, mode)).toThrow(ParseError)
        }
      }
    })

    it('a JSON number that is a safe integer converts by the mode; `-0` reads as 0', () => {
      expect(single(42, 'number').LineNumber).toBe(42)
      expect(single(42, 'bigint').LineNumber).toBe(42n)
      expect(single(-9007199254740991, 'bigint').LineNumber).toBe(-9007199254740991n)
      // A raw body: JSON.stringify would write -0 as 0.
      const negZero = (int64Mode: 'number' | 'bigint') =>
        parseV3Single<{ LineNumber: unknown }>('{"LineNumber":-0}', {
          serverTimezone: 'UTC',
          typeHint: 'Catalog_X',
          metadataIndex,
          shape: { int64Mode },
        }).LineNumber
      expect(Object.is(negZero('number'), 0)).toBe(true)
      expect(negZero('bigint')).toBe(0n)
      // `'string'` is the text: a JSON number's own, as sent.
      expect(single(42, 'string').LineNumber).toBe('42')
    })

    it.each([
      [1.5, 'number 1.5'],
      [9007199254740992, 'number 9007199254740992'],
      [1e300, 'number 1e+300'],
      [true, 'boolean true'],
    ])('a JSON %j — no string, no safe integer — is a ParseError in every mode', (v, shown) => {
      for (const mode of ['number', 'bigint', 'string'] as const) {
        expect(() => single(v, mode)).toThrow(
          `Edm.Int64 field LineNumber: expected a 64-bit integer string, a safe integer or null, got ${shown}`,
        )
      }
    })

    it.each([
      [{}, 'an object'],
      [[], 'an array'],
    ])('a JSON %j fits no Edm.* type — a ParseError in every mode, string included (#367)', (v, shown) => {
      for (const mode of ['number', 'bigint', 'string'] as const) {
        expect(() => single(v, mode)).toThrow(
          schemaGap(`Field LineNumber: expected a value of Edm.Int64, got ${shown}`),
        )
      }
    })

    it('a long value is cut in the message, never quoted whole', () => {
      expect(() => single(`${'9'.repeat(60)}x`, 'bigint')).toThrow(
        `Edm.Int64 field LineNumber: expected a 64-bit integer string, a safe integer or null, got string "${'9'.repeat(50)}…"`,
      )
    })

    it('fails a collection read too — the response, not just one row', () => {
      const body = JSON.stringify({
        value: [
          { Ref_Key: GA, LineNumber: '1' },
          { Ref_Key: GB, LineNumber: '1.5' },
        ],
      })
      expect(() => parseV3Collection(body, { serverTimezone: 'UTC', typeHint: 'Catalog_X', metadataIndex })).toThrow(
        ParseError,
      )
    })
  })

  it('keeps composite ref pair as separate flat string fields (no synthetic grouping)', () => {
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      Recorder: 'recguid',
      Recorder_Type: 'StandardODATA.Document_X',
    })
    const r = parseV3Single<{ Recorder: string; Recorder_Type: string }>(body, {
      serverTimezone: 'UTC',
      typeHint: 'Catalog_X',
      metadataIndex,
    })
    expect(r.Recorder).toBe('recguid')
    expect(r.Recorder_Type).toBe('StandardODATA.Document_X')
  })

  it('groups ValueStorage triple into ValueStorage object', () => {
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      File_Base64Data: 'aGVsbG8=',
      File_Type: 'image/png',
    })
    const r = parseV3Single<{ File: { contentType: string; base64Data: string } }>(body, {
      serverTimezone: 'UTC',
      typeHint: 'Catalog_X',
      metadataIndex,
    })
    expect(r.File).toMatchObject({ contentType: 'image/png', base64Data: 'aGVsbG8=' })
  })

  it('groups ValueStorage triple with null halves into null + removes flat fields', () => {
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      File_Base64Data: null,
      File_Type: null,
    })
    const metadataIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Catalog_X: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            File: { type: 'Edm.Stream', nullable: true },
            File_Base64Data: { type: 'Edm.Binary', nullable: true },
            File_Type: { type: 'Edm.String', nullable: true },
          },
          valueStorages: ['File'],
        },
      },
      entitySetToType: { Catalog_X: 'Catalog_X' },
    }
    const r = parseV3Single<Record<string, unknown>>(body, {
      serverTimezone: 'UTC',
      typeHint: 'Catalog_X',
      metadataIndex,
    })
    expect(r.File).toBeNull()
    expect(r.File_Base64Data).toBeUndefined()
    expect(r.File_Type).toBeUndefined()
  })

  describe('a ValueStorage half without its pair (#284)', () => {
    const metadataIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Catalog_Файлы: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            Файл: { type: 'Edm.Stream', nullable: true },
            Файл_Base64Data: { type: 'Edm.Binary', nullable: true },
            Файл_Type: { type: 'Edm.String', nullable: true },
          },
          valueStorages: ['Файл'],
        },
      },
      entitySetToType: { Catalog_Файлы: 'Catalog_Файлы' },
    }
    const single = (row: Record<string, unknown>) =>
      parseV3Single<Record<string, unknown>>(JSON.stringify(row), {
        serverTimezone: 'UTC',
        typeHint: 'Catalog_Файлы',
        metadataIndex,
      })

    it.each([
      ['Файл_Base64Data', 'aGVsbG8='],
      ['Файл_Type', 'image/png'],
      ['Файл_Base64Data', null],
      ['Файл_Type', null],
    ])('keeps %s = %j sent alone as the field it came as', (key, value) => {
      const r = single({ Ref_Key: GG, [key]: value })
      expect(r).toEqual({ Ref_Key: GG, [key]: value })
    })

    it('a half of another JSON type than its Edm.Binary / Edm.String is a ParseError, never grouped (#368)', () => {
      expect(() => single({ Ref_Key: GG, Файл_Base64Data: 1, Файл_Type: 'image/png' })).toThrow(
        schemaGap('Field Файл_Base64Data: expected a value of Edm.Binary, got number 1'),
      )
    })

    it('keeps bytes beside a null `_Type` as they came — read as null, writing the row back would clear them (#293)', () => {
      const r = single({ Ref_Key: GG, Файл_Base64Data: 'aGk=', Файл_Type: null })
      expect(r).toEqual({ Ref_Key: GG, Файл_Base64Data: 'aGk=', Файл_Type: null })
    })

    it('still groups a pair with one null half into null', () => {
      const r = single({ Ref_Key: GG, Файл_Base64Data: null, Файл_Type: 'image/png' })
      expect(r).toEqual({ Ref_Key: GG, Файл: null })
    })
  })

  it('fails a field outside the schema — a SchemaGapError naming it, whatever its form (#370)', () => {
    const body = JSON.stringify({
      'odata.metadata': '...',
      Grid: [
        [1, 'a'],
        [{ k: 'v' }, []],
      ],
    })
    expect(() => parseV3Single<{ Grid: unknown }>(body, { ...P, serverTimezone: 'UTC' })).toThrow(
      expect.objectContaining({ name: 'ParseError', fields: ['Grid'] }),
    )
  })

  it('fails an array inside a collection — the collection type describes only its own items (#367)', () => {
    const metadataIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Document_X: {
          properties: {
            Товары: { type: 'Collection(StandardODATA.Document_X_Товары_RowType)', nullable: true },
          },
        },
        Document_X_Товары_RowType: { properties: { Код: { type: 'Edm.Int64', nullable: false } } },
      },
      entitySetToType: { Document_X: 'Document_X' },
    }
    const body = JSON.stringify({ Товары: [{ Код: '5' }, [{ Код: 'ABC' }]] })
    expect(() =>
      parseV3Single<{ Товары: unknown }>(body, { serverTimezone: 'UTC', typeHint: 'Document_X', metadataIndex }),
    ).toThrow(schemaGap('Field Товары[1]: expected a value of StandardODATA.Document_X_Товары_RowType, got an array'))
  })

  it("decimalMode 'string': a fractional number as the exact text sent; a date stays a OneCDateTime (0.14: no dateMode)", () => {
    const body =
      '{"value":[{"Date":"2025-03-15T15:30:00","EmptyDate":"0001-01-01T00:00:00","Сумма":1.10,"Цена":12345678901234567.89}]}'
    const metadataIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Catalog_X: {
          properties: {
            Date: { type: 'Edm.DateTime', nullable: true },
            EmptyDate: { type: 'Edm.DateTime', nullable: true },
            Сумма: { type: 'Edm.Double', nullable: true },
            Цена: { type: 'Edm.Double', nullable: true },
          },
        },
      },
      entitySetToType: { Catalog_X: 'Catalog_X' },
    }
    const opts = { serverTimezone: 'Europe/Moscow', typeHint: 'Catalog_X', metadataIndex }
    const exact = parseV3Collection<Record<string, unknown>>(body, { ...opts, shape: { decimalMode: 'string' } })
      .value[0]
    expect(exact?.Сумма).toBe('1.10')
    expect(exact?.Цена).toBe('12345678901234567.89')
    expect(String(exact?.Date)).toBe('2025-03-15T15:30:00')
    expect(exact?.EmptyDate).toBeNull()
    // `'number'` (the default): `1.10` is 1.1 exactly; the long one no number holds — a ParseError naming it.
    expect(() => parseV3Collection(body, opts)).toThrow(
      /Edm\.Double field value\[0\]\.Цена: 12345678901234567\.89 does not survive a number without loss/,
    )
  })

  it('parses nested tabular rows with THEIR OWN schema (Int64 / DateTime / ValueStorage)', () => {
    const nestedIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Document_X: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            Код: { type: 'Edm.Int64', nullable: false },
            Товары: { type: 'Collection(StandardODATA.Document_X_Товары_RowType)', nullable: true },
          },
        },
        Document_X_Товары_RowType: {
          properties: {
            LineNumber: { type: 'Edm.Int64', nullable: false },
            ДатаОтгрузки: { type: 'Edm.DateTime', nullable: true },
            Файл_Base64Data: { type: 'Edm.Binary', nullable: true },
            Файл_Type: { type: 'Edm.String', nullable: true },
          },
          valueStorages: ['Файл'],
        },
      },
      entitySetToType: { Document_X: 'Document_X' },
    }
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      Товары: [
        { LineNumber: '5', ДатаОтгрузки: '2025-03-16T00:00:00', Файл_Base64Data: 'aGk=', Файл_Type: 'image/png' },
      ],
    })
    const r = parseV3Single<{ Товары: Record<string, unknown>[] }>(body, {
      serverTimezone: 'UTC',
      typeHint: 'Document_X',
      metadataIndex: nestedIndex,
    })
    const row = r.Товары[0] as Record<string, unknown>
    // Without the nested-schema fix these would be looked up in Document_X
    // (which lacks LineNumber/ДатаОтгрузки/Файл*) and pass through unconverted.
    expect(row.LineNumber).toBe(5)
    expect(typeof row.LineNumber).toBe('number')
    expect(String(row.ДатаОтгрузки)).toBe('2025-03-16T00:00:00')
    expect(row.Файл).toMatchObject({ contentType: 'image/png', base64Data: 'aGk=' })
    expect(row).not.toHaveProperty('Файл_Base64Data')
    expect(row).not.toHaveProperty('Файл_Type')
  })

  it('keeps an entity under a name the schema does not declare as it came — the parent schema does not bleed into it, no date is guessed', () => {
    const nestedIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Document_X: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            // Document_X declares `Код` as Int64; the expanded `Owner` entity
            // (a navigation property, absent from `properties`) also has a `Код`
            // that is a plain string. Old behavior reused Document_X's schema for
            // the nested object → Number('ABC-1') = NaN.
            Код: { type: 'Edm.Int64', nullable: false },
          },
        },
      },
      entitySetToType: { Document_X: 'Document_X' },
    }
    const body = JSON.stringify({
      'odata.metadata': '...',
      Ref_Key: GG,
      Owner: { Ref_Key: GO, Код: 'ABC-1', Дата: '2025-03-16T00:00:00' },
    })
    // Outside the schema → never read by the parent's (no NaN, no date guessed, #367): a SchemaGapError naming it,
    // for the client to settle by a refreshed schema (#370).
    expect(() =>
      parseV3Single<{ Owner: Record<string, unknown> }>(body, {
        serverTimezone: 'UTC',
        typeHint: 'Document_X',
        metadataIndex: nestedIndex,
      }),
    ).toThrow(expect.objectContaining({ name: 'ParseError', fields: ['Owner'] }))
  })

  describe('an expanded entity is parsed with its target schema (#283)', () => {
    const navIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Document_X: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            Контрагент_Key: { type: 'Edm.Guid', nullable: true },
          },
          navigation: {
            Контрагент: { type: 'Catalog_Контрагенты' },
            Строки: { type: 'Catalog_Контрагенты', collection: true },
            Висячая: { type: 'Catalog_Нет' },
          },
        },
        Catalog_Контрагенты: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            Код: { type: 'Edm.Int64', nullable: false },
            Дата: { type: 'Edm.DateTime', nullable: true },
            Описание: { type: 'Edm.String', nullable: true },
            Файл_Base64Data: { type: 'Edm.Binary', nullable: true },
            Файл_Type: { type: 'Edm.String', nullable: true },
          },
          valueStorages: ['Файл'],
        },
      },
      entitySetToType: { Document_X: 'Document_X', Catalog_Контрагенты: 'Catalog_Контрагенты' },
    }
    const single = (row: Record<string, unknown>, int64Mode: 'number' | 'bigint' | 'string' = 'number') =>
      parseV3Single<Record<string, Record<string, unknown>>>(JSON.stringify(row), {
        serverTimezone: 'UTC',
        typeHint: 'Document_X',
        metadataIndex: navIndex,
        shape: { int64Mode },
      })

    it('converts Edm.Int64, Edm.DateTime and groups ValueStorage of the expanded entity', () => {
      const r = single({
        Ref_Key: GG,
        Контрагент: {
          Ref_Key: GK,
          Код: '5',
          Дата: '2025-03-16T00:00:00',
          Описание: '2025-03-16T00:00:00',
          Файл_Base64Data: 'aGk=',
          Файл_Type: 'image/png',
        },
      })
      expect(r.Контрагент).toEqual({
        Ref_Key: GK,
        Код: 5,
        Дата: OneCDateTime.parse('2025-03-16T00:00:00', 'UTC'),
        // An Edm.String looking like a date stays a string: the schema, not the heuristic, decides.
        Описание: '2025-03-16T00:00:00',
        Файл: { contentType: 'image/png', base64Data: 'aGk=' },
      })
      expect(single({ Контрагент: { Код: '5' } }, 'bigint').Контрагент?.Код).toBe(5n)
      expect(single({ Контрагент: { Код: '5' } }, 'string').Контрагент?.Код).toBe('5')
    })

    it('refuses an Edm.Int64 or an Edm.DateTime of the expanded entity that breaks its schema', () => {
      expect(() => single({ Контрагент: { Код: '12x' } })).toThrow(ParseError)
      // The message names the field by its path from the row (#367).
      expect(() => single({ Контрагент: { Код: '12x' } })).toThrow(/Edm\.Int64 field Контрагент\.Код/)
      expect(() => single({ Контрагент: { Дата: '2026-02-30T00:00:00' } })).toThrow(
        /Edm\.DateTime field Контрагент\.Дата/,
      )
    })

    it('parses each entity of an expanded collection with the target schema, in a collection response too', () => {
      const r = parseV3Collection<Record<string, unknown[]>>(
        JSON.stringify({ value: [{ Строки: [{ Код: '1' }, { Код: '2' }] }] }),
        { serverTimezone: 'UTC', typeHint: 'Document_X', metadataIndex: navIndex },
      )
      expect(r.value[0]?.Строки).toEqual([{ Код: 1 }, { Код: 2 }])
    })

    it('keeps a lone ValueStorage half of the expanded entity as it came (#284)', () => {
      expect(single({ Контрагент: { Файл_Base64Data: 'aGk=' } }).Контрагент).toEqual({ Файл_Base64Data: 'aGk=' })
    })

    it('keeps null for an expanded reference to nothing', () => {
      expect(single({ Контрагент: null }).Контрагент).toBeNull()
    })

    it('fails an expanded entity whose target has no schema, and one the index records no navigation for (#370)', () => {
      expect(() => single({ Висячая: { Код: '12x' } })).toThrow(
        schemaGap('Field Висячая: no schema for its type Catalog_Нет'),
      )
      expect(single({ Висячая: null }).Висячая).toBeNull()
      const { navigation: _, ...withoutNavigation } = navIndex.schemas.Document_X as NonNullable<
        MetadataIndex['schemas'][string]
      >
      const old: MetadataIndex = { ...navIndex, schemas: { ...navIndex.schemas, Document_X: withoutNavigation } }
      // A navigation the index does not record is a field outside its schema (#370).
      expect(() =>
        parseV3Single<Record<string, Record<string, unknown>>>(JSON.stringify({ Контрагент: { Код: '5' } }), {
          serverTimezone: 'UTC',
          typeHint: 'Document_X',
          metadataIndex: old,
        }),
      ).toThrow(expect.objectContaining({ name: 'ParseError', fields: ['Контрагент'] }))
    })
  })

  it('converts Edm.DateTime sentinel to null when shape.dateMode=date (default)', () => {
    const body = JSON.stringify({
      value: [{ Ref_Key: GA, Date: '0001-01-01T00:00:00' }],
    })
    const metadataIndex: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      schemas: {
        Catalog_X: {
          properties: {
            Ref_Key: { type: 'Edm.Guid', nullable: false },
            Date: { type: 'Edm.DateTime', nullable: true },
          },
        },
      },
      entitySetToType: { Catalog_X: 'Catalog_X' },
    }
    const r = parseV3Collection<{ Date: OneCDateTime | null }>(body, {
      serverTimezone: 'Europe/Moscow',
      typeHint: 'Catalog_X',
      metadataIndex,
    })
    expect(r.value[0]?.Date).toBeNull()
  })
})

describe('V3 parser — date-times parseInZone used to drop or shift (#193)', () => {
  const index: MetadataIndex = {
    schemaNamespace: 'StandardODATA',
    schemas: {
      Catalog_X: {
        properties: {
          Date: { type: 'Edm.DateTime', nullable: true },
          Code: { type: 'Edm.String', nullable: true },
        },
      },
    },
    entitySetToType: { Catalog_X: 'Catalog_X' },
  }
  const typed = (value: Record<string, unknown>[], serverTimezone = TZ) =>
    parseV3Collection<{ Date: OneCDateTime | null; Code: unknown }>(JSON.stringify({ value }), {
      serverTimezone,
      typeHint: 'Catalog_X',
      metadataIndex: index,
    })

  it('reads a year below 1000 (a typo such as 0202) instead of failing the whole collection', () => {
    const r = typed([{ Date: '0202-03-15T00:00:00' }, { Date: '2025-03-15T00:00:00' }], 'UTC')
    expect(r.value[0]?.Date?.toDate().toISOString()).toBe('0202-03-15T00:00:00.000Z')
    expect(r.value[1]?.Date?.toDate().toISOString()).toBe('2025-03-15T00:00:00.000Z')
  })

  it('still reads the 1С empty date as null, before any zone conversion', () => {
    expect(typed([{ Date: ONEC_EMPTY_DATE }]).value[0]?.Date).toBeNull()
    expect(parseV3Single<{ D: unknown }>(JSON.stringify({ D: ONEC_EMPTY_DATE }), P).D).toBeNull()
  })

  it('takes only the exact empty date for null — not a value it merely starts', () => {
    expect(() => typed([{ Date: '0001-01-01T00:00:00garbage' }])).toThrow(ParseError)
    // A fraction of a second is no 1С date-time (its precision is a second): refused, not read as one (#368).
    expect(() => parseV3Single(JSON.stringify({ D: '0001-01-01T00:00:00.250' }), P)).toThrow(
      /Edm\.DateTime field D: OneCDateTime\.parse: "0001-01-01T00:00:00\.250" is no 1С date-time/,
    )
    expect(String(parseV3Single<{ D: unknown }>(JSON.stringify({ D: '0001-01-01T00:00:01' }), P).D)).toBe(
      '0001-01-01T00:00:01',
    )
  })

  it('fails a schema-typed Edm.DateTime that is not a string or null', () => {
    expect(() => typed([{ Date: 20260315 }])).toThrow(
      'Edm.DateTime field value[0].Date: expected a date-time string or null, got number 20260315',
    )
  })

  it('reads a time a daylight-saving switch skips moved forward by the gap', () => {
    const r = typed([{ Date: '2018-11-04T00:30:00' }], 'America/Sao_Paulo')
    // 00:30 does not exist that night; 01:30 -02:00 does.
    expect(r.value[0]?.Date?.toDate().toISOString()).toBe('2018-11-04T03:30:00.000Z')
    // The clock itself is kept as 1С sent it.
    expect(String(r.value[0]?.Date)).toBe('2018-11-04T00:30:00')
  })

  it('fails a schema-typed Edm.DateTime that names no real date with a ParseError naming the field', () => {
    expect(() => typed([{ Date: '2026-02-30T00:00:00' }])).toThrow(ParseError)
    expect(() => typed([{ Date: '2026-02-30T00:00:00' }])).toThrow(
      /^Edm\.DateTime field value\[0\]\.Date: OneCDateTime: no such date or time of day/,
    )
  })

  it('reads no date-time off a string outside the schema — a SchemaGapError naming the field (#367, #370)', () => {
    expect(() => parseV3Single<{ Note: unknown }>(JSON.stringify({ Note: '2026-13-45T99:00:00' }), P)).toThrow(
      expect.objectContaining({ name: 'ParseError', fields: ['Note'] }),
    )
  })
})

describe('V3 parser — a `__proto__` key in the body is the row’s own field (#275)', () => {
  const ownProto = (o: object): unknown => Object.getOwnPropertyDescriptor(o, '__proto__')?.value
  // A schema declaring `__proto__` as fields — built by JSON.parse, which makes each an own key, never a prototype.
  const protoIndex = JSON.parse(`{
    "schemaNamespace": "StandardODATA",
    "schemas": {
      "Catalog_P": { "properties": {
        "__proto__": { "type": "StandardODATA.X", "nullable": true },
        "a": { "type": "Edm.Int32", "nullable": true } } },
      "Catalog_S": { "properties": {
        "__proto__": { "type": "Edm.String", "nullable": true },
        "Nested": { "type": "StandardODATA.Nest", "nullable": true },
        "Rows": { "type": "Collection(StandardODATA.Row)", "nullable": true } } },
      "X": { "properties": { "x": { "type": "Edm.Int32", "nullable": true } } },
      "Nest": { "properties": { "__proto__": { "type": "StandardODATA.Y", "nullable": true } } },
      "Y": { "properties": { "y": { "type": "Edm.Int32", "nullable": true } } },
      "Row": { "properties": { "__proto__": { "type": "StandardODATA.Z", "nullable": true } } },
      "Z": { "properties": { "z": { "type": "Edm.Int32", "nullable": true } } }
    },
    "entitySetToType": { "Catalog_P": "Catalog_P", "Catalog_S": "Catalog_S" }
  }`) as MetadataIndex
  const PP = { serverTimezone: TZ, metadataIndex: protoIndex, typeHint: 'Catalog_P' }
  const PS = { serverTimezone: TZ, metadataIndex: protoIndex, typeHint: 'Catalog_S' }

  it('a collection row keeps its keys and its Object prototype', () => {
    const r = parseV3Collection<Record<string, unknown>>('{"value":[{"__proto__":{"x":1},"a":2}]}', PP)
    const row = r.value[0] as Record<string, unknown>
    expect(Object.keys(row)).toEqual(['__proto__', 'a'])
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
    expect(row.x).toBeUndefined()
    expect(ownProto(row)).toEqual({ x: 1 })
    // biome-ignore lint/suspicious/noPrototypeBuiltins: the point is that the row's own prototype method works
    expect(row.hasOwnProperty('a')).toBe(true)
  })

  it('a single entity and a nested object do too', () => {
    const row = parseV3Single<Record<string, unknown>>(
      '{"odata.metadata":"m","__proto__":"s","Nested":{"__proto__":{"y":1}},"Rows":[{"__proto__":{"z":1}}]}',
      PS,
    )
    expect(Object.keys(row)).toEqual(['__proto__', 'Nested', 'Rows'])
    expect(ownProto(row)).toBe('s')
    const nested = row.Nested as Record<string, unknown>
    expect(Object.getPrototypeOf(nested)).toBe(Object.prototype)
    expect(ownProto(nested)).toEqual({ y: 1 })
    expect(nested.y).toBeUndefined()
    const tab = (row.Rows as Record<string, unknown>[])[0] as Record<string, unknown>
    expect(ownProto(tab)).toEqual({ z: 1 })
    expect(tab.z).toBeUndefined()
  })

  it('serializes back with the field', () => {
    const r = parseV3Collection('{"value":[{"__proto__":{"x":1}}]}', PP)
    expect(JSON.stringify(r.value[0])).toBe('{"__proto__":{"x":1}}')
  })
})
