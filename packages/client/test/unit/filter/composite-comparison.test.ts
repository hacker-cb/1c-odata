// #402 — a field of composite type (`<P>` beside `<P>_Type`, both `Edm.String` in the EDMX) is compared in the
// filter DSL by the type of the value given, as a read gives it (#389): 1С matches `Значение eq true` with the rows
// whose `Значение_Type` is `Edm.Boolean` and value `true`, and `Значение eq 'true'` with none (Nexus, `tvip-trade`,
// 2026-12-06: 1200 rows, `$count` 1200 and 0). A typed literal against a composite holding no value of that type is
// taken and matches no row (УТ 11.5 test base, 2026-12-07: `eq 5`, `eq datetime'…'` → `$count` 0, no error).
import { describe, expect, expectTypeOf, it } from 'vitest'
import { InvalidArgumentError } from '../../../src/errors.js'
import { and, any, guid, toFilterString } from '../../../src/filter.js'
import { BasicAuth, ODataV3Client, OneCDateTime } from '../../../src/index.js'
import {
  type FieldExprMap,
  type FilterExpression,
  filterFieldsOf,
  staleFilterField,
} from '../../../src/query/filter-internal.js'
import type { MetadataIndex } from '../../../src/validate.js'
import { testIndex } from '../../fixtures/schema.js'

const TZ = 'Europe/Moscow'
const G = '1b949f04-b71e-11ec-abb9-00155df1a804'

// The type MIGRATION.md gives a composite field as its rows read — no `Date`: a read gives a `OneCDateTime`.
type Value = string | boolean | number | bigint | OneCDateTime | null
interface Row {
  Ref_Key: string
  Значение: Value
  Значение_Type: string
  Описание: string
  Файл: string
  Файл_Type: string
  'Владелец/Значение': Value
  Строки: { Значение: Value }[]
}

const index = testIndex({
  sets: {
    Catalog_X: {
      properties: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Значение: 'Edm.String',
        Значение_Type: 'Edm.String',
        Описание: 'Edm.String',
        Владелец_Key: 'Edm.Guid',
        Строки: 'Collection(Catalog_X_Строки_RowType)',
        // A ValueStorage: its `_Type` is a content type, not a composite's dispatch.
        Файл: 'Edm.Stream',
        Файл_Base64Data: 'Edm.Binary',
        Файл_Type: 'Edm.String',
      },
      navigation: { Владелец: 'Catalog_Y' },
    },
    Catalog_Y: {
      properties: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        Значение: 'Edm.String',
        Значение_Type: 'Edm.String',
      },
    },
  },
  complex: { Catalog_X_Строки_RowType: { Значение: 'Edm.String', Значение_Type: 'Edm.String' } },
})

function client(metadataIndex: MetadataIndex = index) {
  return new ODataV3Client({
    baseUrl: 'http://1c.test/odata',
    auth: BasicAuth({ username: 'u', password: 'p' }),
    serverTimezone: TZ,
    metadataIndex,
  })
}

const where = (fn: (f: FieldExprMap<Row>) => FilterExpression, metadataIndex?: MetadataIndex): string =>
  toFilterString(client(metadataIndex).query<Row>('Catalog_X').filter(fn).state.filter as FilterExpression)

/** The error building `fn` ends in — never a filter. */
function refused(fn: (f: FieldExprMap<Row>) => FilterExpression): InvalidArgumentError {
  try {
    where(fn)
  } catch (e) {
    expect(e).toBeInstanceOf(InvalidArgumentError)
    return e as InvalidArgumentError
  }
  throw new Error('the filter was built')
}

describe('a composite field compares by the type of the value given (#402)', () => {
  it('a boolean bare — what 1С matches the Edm.Boolean rows by', () => {
    expect(where((f) => f.Значение.eq(true))).toBe('Значение eq true')
    expect(where((f) => f.Значение.ne(false))).toBe('Значение ne false')
    // A boxed one, as `JSON.stringify` would write it.
    // biome-ignore lint/style/useConsistentBuiltinInstantiation: a boxed boolean is the case under test
    expect(where((f) => f.Значение.eq(new Boolean(true) as unknown as boolean))).toBe('Значение eq true')
  })

  it('a number bare, in decimal — never an exponent; a bigint bare', () => {
    expect(where((f) => f.Значение.eq(5))).toBe('Значение eq 5')
    expect(where((f) => f.Значение.eq(-123.45))).toBe('Значение eq -123.45')
    expect(where((f) => f.Значение.eq(1e21))).toBe('Значение eq 1000000000000000000000')
    expect(where((f) => f.Значение.eq(12345678901234567890n))).toBe('Значение eq 12345678901234567890')
    expect(where((f) => f.Значение.eq(Object(5n) as unknown as bigint))).toBe('Значение eq 5')
  })

  it('a OneCDateTime or a Date as datetime — a Date by its clock in serverTimezone', () => {
    expect(where((f) => f.Значение.eq(OneCDateTime.parse('2026-01-15T10:30:00')))).toBe(
      "Значение eq datetime'2026-01-15T10:30:00'",
    )
    expect(where((f) => f.Значение.eq(new Date('2026-01-15T07:30:00Z')))).toBe(
      "Значение eq datetime'2026-01-15T10:30:00'",
    )
  })

  it('a string quoted, as in 0.14 / 0.15 — never read for a number, a date or a GUID by its look', () => {
    expect(where((f) => f.Значение.eq('true'))).toBe("Значение eq 'true'")
    expect(where((f) => f.Значение.eq('1.5'))).toBe("Значение eq '1.5'")
    expect(where((f) => f.Значение.eq('2026-01-15T00:00:00'))).toBe("Значение eq '2026-01-15T00:00:00'")
    expect(where((f) => f.Значение.eq(G))).toBe(`Значение eq '${G}'`)
    expect(where((f) => f.Значение.eq("O'Brien"))).toBe("Значение eq 'O''Brien'")
  })

  it('null as null; a field as its text', () => {
    expect(where((f) => f.Значение.eq(null))).toBe('Значение eq null')
    expect(where((f) => f.Значение.eq(f['Владелец/Значение']))).toBe('Значение eq Владелец/Значение')
  })

  it('every comparison operator writes it so — an ordering one narrowed by the type, as advised', () => {
    for (const op of ['eq', 'ne', 'gt', 'ge', 'lt', 'le'] as const) {
      expect(where((f) => f.Значение[op](5))).toBe(`Значение ${op} 5`)
    }
    expect(where((f) => and(f.Значение_Type.eq('Edm.Double'), f.Значение.gt(5)))).toBe(
      "Значение_Type eq 'Edm.Double' and Значение gt 5",
    )
    expect(where((f) => f.Значение.le(OneCDateTime.parse('2026-01-15T00:00:00')))).toBe(
      "Значение le datetime'2026-01-15T00:00:00'",
    )
  })

  it('through a navigation and in a lambda over a tabular part', () => {
    expect(where((f) => f['Владелец/Значение'].eq(true))).toBe('Владелец/Значение eq true')
    expect(where((f) => any(f.Строки, (r) => r.Значение.eq(7)))).toBe('Строки/any(t0: t0/Значение eq 7)')
  })

  it('guid() is refused — a reference compares by cast(), which the message names', () => {
    const e = refused((f) => f.Значение.eq(guid(G) as unknown as string))
    expect(e.argument).toBe('Значение')
    expect(e.message).toContain('cast(')
  })

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an invalid Date', new Date(Number.NaN)],
    ['a plain object', { a: 1 }],
    ['an array', [true]],
    ['undefined', undefined],
    [
      'a value whose conversion throws',
      {
        valueOf: () => {
          throw new Error('boom')
        },
      },
    ],
  ])('%s is an InvalidArgumentError naming the field', (_name, v) => {
    const e = refused((f) => f.Значение.eq(v as never))
    expect(e.argument).toBe('Значение')
  })

  it('a numeric value read as text (decimalMode / int64Mode string) is a string: compare it as a number', () => {
    const read = '1.50'
    expect(where((f) => f.Значение.eq(read))).toBe("Значение eq '1.50'")
    expect(where((f) => f.Значение.eq(Number(read)))).toBe('Значение eq 1.5')
    expect(where((f) => f.Значение.eq(BigInt('9007199254740993')))).toBe('Значение eq 9007199254740993')
  })

  it('the types: every scalar a read gives, a Date, and the ordering operators', () => {
    type F = FieldExprMap<Row>['Значение']
    expectTypeOf<Parameters<F['eq']>[0]>().toMatchTypeOf<unknown>()
    expectTypeOf<Date>().toMatchTypeOf<Parameters<F['eq']>[0]>()
    expectTypeOf<OneCDateTime>().toMatchTypeOf<Parameters<F['gt']>[0]>()
    expectTypeOf<bigint>().toMatchTypeOf<Parameters<F['lt']>[0]>()
    // Typed only, never built: each would be refused at run time too.
    // A union of two families of a plain field — `number | string` under two decimalModes — takes its own types only.
    type Mixed = FieldExprMap<{ Сумма: number | string }>['Сумма']
    expectTypeOf<boolean>().not.toMatchTypeOf<Parameters<Mixed['eq']>[0]>()
    expectTypeOf<Date>().not.toMatchTypeOf<Parameters<Mixed['gt']>[0]>()
    const typedOnly = [
      // @ts-expect-error — an object is no value of a composite field
      (f: FieldExprMap<Row>) => f.Значение.eq({ a: 1 }),
      // A field of one family keeps its own surface: a string field takes no number.
      // @ts-expect-error — a number against a string field
      (f: FieldExprMap<Row>) => f.Описание.gt(5),
    ]
    expect(typedOnly).toHaveLength(2)
  })

  it('a field that is no composite keeps its declared type: an Edm.String refuses a boolean', () => {
    expect(refused((f) => (f.Описание as unknown as { eq(v: unknown): FilterExpression }).eq(true)).argument).toBe(
      'Описание',
    )
    // A ValueStorage (`Файл` Edm.Stream with its halves) is no composite: its `_Type` is a content type.
    expect(where((f) => f.Файл_Type.eq('text/plain'))).toBe("Файл_Type eq 'text/plain'")
    expect(refused((f) => (f.Файл as unknown as { eq(v: unknown): FilterExpression }).eq(true)).argument).toBe('Файл')
  })

  it('a client sends it as built', async () => {
    let url = ''
    const c = new ODataV3Client({
      baseUrl: 'http://1c.test/odata',
      auth: BasicAuth({ username: 'u', password: 'p' }),
      serverTimezone: TZ,
      metadataIndex: index,
      fetch: async (input: string | URL | Request) => {
        url = String(input)
        return new Response(JSON.stringify({ value: [] }), { headers: { 'content-type': 'application/json' } })
      },
    })
    await c
      .query<Row>('Catalog_X')
      .filter((f) => f.Значение.eq(true))
      .get()
    expect(new URL(url).searchParams.get('$filter')).toBe('Значение eq true')
  })

  it('a filter built where the field was no composite is stale where it is one now, and the other way', () => {
    const plain = testIndex({ sets: { Catalog_X: { Ref_Key: 'Edm.Guid', Значение: 'Edm.String' } } })
    const q = client(plain)
      .query<Row>('Catalog_X')
      .filter((f) => f.Значение.eq('true'))
    const uses = filterFieldsOf(q.state.filter as FilterExpression)
    const rows = index.schemas.Catalog_X
    expect(rows).toBeDefined()
    if (rows === undefined) return
    expect(staleFilterField(index, rows, uses)).toBe('Значение')
    const back = client(index)
      .query<Row>('Catalog_X')
      .filter((f) => f.Значение.eq(true))
    const plainRows = plain.schemas.Catalog_X
    if (plainRows === undefined) return
    expect(staleFilterField(plain, plainRows, filterFieldsOf(back.state.filter as FilterExpression))).toBe('Значение')
  })
})
