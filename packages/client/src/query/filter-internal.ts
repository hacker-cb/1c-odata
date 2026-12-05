// packages/client/src/query/filter-internal.ts
import { literalOfType } from '../edm.js'
import { InvalidArgumentError, ODataError } from '../errors.js'
import { formatNumberLiteral } from '../format-number.js'
import type { OneCDateTime } from '../one-c-datetime.js'
import { GUID_RE } from '../scalars.js'
import { schemaOfPathSegments, schemaOfRef } from '../schema-lookup.js'
import type { Guid } from '../types/core.js'
import { formatScalarLiteral } from '../url-builder.js'
import type { EntitySchema, MetadataIndex } from '../validate.js'
import type { FilterFieldUse } from './schema-check.js'

declare const filterExpressionBrand: unique symbol
declare const fieldExprBrand: unique symbol

/**
 * Compiled filter expression. Public surface is the nominal brand — use
 * `toFilterString(f)` from `@1c-odata/client` to extract the OData V3 wire
 * string. The internal wire field is an implementation detail.
 *
 * The brand field is structurally inaccessible to consumers (private
 * unique-symbol key), so plain objects cannot satisfy this interface — only
 * values produced by the filter DSL (`and`, `or`, `not`, `raw`, `any`, `all`,
 * or field-expression method calls) qualify.
 *
 * @public
 */
export interface FilterExpression {
  readonly [filterExpressionBrand]: never
  /** @internal */
  readonly _expr: string
}

/**
 * Compiled field-or-function sub-expression. Like `FilterExpression`, the
 * public surface is a nominal brand — plain objects cannot satisfy this
 * interface, so callers of `eq(v: V | FieldExpr<V>)` etc. can only pass
 * values produced by the DSL proxy (`f.<Field>`, lambda parameters in
 * `any()`/`all()`, or compose-style method results).
 *
 * The brand carries `V` so the generic parameter remains tracked after
 * `_phantom` is stripped from the public `.d.ts`.
 *
 * @public
 */
export interface FieldExpr<V> {
  readonly [fieldExprBrand]: V
  /** @internal */
  readonly _expr: string
  /** @internal */
  readonly _phantom?: V
}

/** @internal — internal field expression with attached compile context. */
export interface InternalFieldExpr<V> extends FieldExpr<V> {
  readonly _ctx: CompileContext
}

/** @internal — per-compileFilter mutable state (timezone + lambda counter + schema index). */
export interface CompileContext {
  readonly serverTimezone: string
  /** Mutable lambda counter — incremented per `any()`/`all()` use. */
  lambdaCounter: { value: number }
  /**
   * The index the filtered entity's schema came from, where the query has one:
   * `any()`/`all()` resolve a tabular part's row type through it.
   */
  readonly metadataIndex?: MetadataIndex | undefined
  /**
   * Where the fields the filter used are written down — each path from the
   * query's rows, for the check against the schema the request goes with
   * (`checkQueryNames`). None: not recorded.
   */
  readonly fields?: FilterFieldUse[] | undefined
}

/**
 * The path from the query's rows of each field expression the proxy built —
 * `Контрагент/Наименование`, or `Товары/Номенклатура_Key` for a lambda's
 * field — so a lambda over it knows its rows' path.
 */
const fieldPaths = new WeakMap<object, string>()

/**
 * The fields each filter `filter()` stored used, as {@link CompileContext.fields}
 * recorded them — kept beside the expression, so a query's copy (`stream()`'s
 * pages) carries them with its state.
 */
const filterFields = new WeakMap<object, readonly FilterFieldUse[]>()

/** @internal — note the fields `filter` used. */
export function noteFilterFields(filter: FilterExpression, fields: readonly FilterFieldUse[]): void {
  filterFields.set(filter, fields)
}

/** @internal — the fields `filter` used, where `filter()` noted them. */
export function filterFieldsOf(filter: FilterExpression | undefined): readonly FilterFieldUse[] | undefined {
  return filter === undefined ? undefined : filterFields.get(filter)
}

/**
 * The declared EDM type of each field expression the proxy built from a schema
 * property (`Edm.Guid`, `Collection(<ns>.<Row>)`, …). Kept beside the frozen
 * expression rather than on it, so no internal key shadows a 1С field name.
 */
const fieldTypes = new WeakMap<object, string>()

/**
 * Every expression the DSL itself built — filters and field expressions alike.
 * What tells an expression from a value: an `_expr` field proves nothing, since
 * any object parsed from JSON can carry one, but membership here cannot be
 * forged by data.
 */
const dslExpressions = new WeakSet<object>()

/**
 * `v` as a condition — what `filter()` takes from its callback and the
 * combinators (`and`, `or`, `not`, `any`, `all`) take as operands: an
 * expression, read by its `_expr` text as the combinators always read it (so a
 * copy of one, or one another copy of this package built, still counts).
 * Anything else — `undefined` from untyped code, `null`, a string, an object
 * without `_expr` text — is an `InvalidArgumentError` naming `argument`, and so
 * is a `guid()` literal: a value to compare with, not a condition.
 *
 * @internal
 */
export function asCondition(v: unknown, argument: string): FilterExpression {
  if (typeof v === 'object' && v !== null && guidLiterals.has(v)) {
    throw new InvalidArgumentError(
      `${argument} got a guid() literal — a value to compare a field with (f.<Field>.eq(guid(…))), not a condition`,
      { argument, received: (v as { _expr: string })._expr },
    )
  }
  const holder = (typeof v === 'object' && v !== null) || typeof v === 'function'
  let text: unknown
  try {
    text = holder ? (v as { _expr?: unknown })._expr : undefined
  } catch (cause) {
    // A revoked Proxy, a throwing getter: unreadable is no condition either.
    throw new InvalidArgumentError(`${argument} cannot be read as a filter expression`, {
      argument,
      received: v,
      cause,
    })
  }
  if (typeof text !== 'string') {
    throw new InvalidArgumentError(
      `${argument} must be a filter expression (f.<Field>.eq(…), and(…), raw(…)); received ${
        v === null ? 'null' : holder ? 'an object without _expr text' : typeof v
      }`,
      { argument, received: v },
    )
  }
  // The DSL's own expressions are frozen; anything else is read once, here, and
  // its text kept — a getter cannot hand the renderer other text later.
  return dslExpressions.has(v as object) ? (v as FilterExpression) : makeFilter(text)
}

/**
 * The compile context of `any()` / `all()`'s collection operand — an
 * `InvalidArgumentError` where untyped code passed no field the DSL built
 * (`undefined`, a plain object), rather than a `TypeError` reading it.
 *
 * @internal
 */
export function lambdaContext(field: unknown, argument: string): { ctx: CompileContext; expr: string } {
  let ctx: unknown
  let expr: unknown
  try {
    if (typeof field === 'object' && field !== null) {
      ctx = (field as { _ctx?: unknown })._ctx
      expr = (field as { _expr?: unknown })._expr
    }
  } catch (cause) {
    throw new InvalidArgumentError(`${argument} cannot be read as a field of the filter`, {
      argument,
      received: field,
      cause,
    })
  }
  if (!isCompileContext(ctx) || typeof expr !== 'string') {
    throw new InvalidArgumentError(`${argument} must be a collection field of the filter (f.<Field>)`, {
      argument,
      received: field,
    })
  }
  return { ctx, expr }
}

/** Whether `v` has the shape of a `CompileContext` the field proxy made. */
function isCompileContext(v: unknown): v is CompileContext {
  if (typeof v !== 'object' || v === null) return false
  const c = v as { serverTimezone?: unknown; lambdaCounter?: { value?: unknown } | null }
  return (
    typeof c.serverTimezone === 'string' &&
    typeof c.lambdaCounter === 'object' &&
    c.lambdaCounter !== null &&
    typeof c.lambdaCounter.value === 'number'
  )
}

/** Register `expr` as built by the DSL and return it. */
function dslExpression<T extends object>(expr: T): T {
  dslExpressions.add(expr)
  return expr
}

/**
 * A frozen `FilterExpression` over the OData V3 string `expr`, registered as
 * built by the DSL.
 *
 * @internal
 */
export function makeFilter(expr: string): FilterExpression {
  const filter = dslExpression(Object.freeze({ _expr: expr }))
  dslFilters.add(filter)
  return filter as unknown as FilterExpression
}

/**
 * The filters among `dslExpressions` — what `makeFilter` built (comparisons,
 * `raw`, `and`/`or`/`not`, `any`/`all`), as against field expressions. Such
 * text carries its own operators, so where it lands in a value slot (untyped
 * code: the types take only field expressions there) it is written in
 * parentheses, keeping its grouping.
 */
const dslFilters = new WeakSet<object>()

/**
 * The OData literal of a comparison or operator argument: a scalar by its JS
 * type, or an expression the DSL built (a field as the value, `f.A.eq(f.B)`)
 * as its own text. Any other object with an `_expr` field is refused — taken
 * as an expression, a value from outside would rewrite the filter. `undefined`,
 * a function and a symbol are refused too — a missing variable or property, or
 * a method passed uncalled, not a value: `null` compares with a null field. Reading a value that is not the DSL's can fail
 * on its own (no prototype, a `toString` that is not a function, a revoked
 * `Proxy`): that is an `InvalidArgumentError` naming the field too, the
 * failure its `cause`.
 */
function formatLiteral(v: unknown, ctx: CompileContext, argument: string): string {
  if (v === null) return 'null'
  if (typeof v === 'object' && guidLiterals.has(v)) {
    throw new InvalidArgumentError(
      `guid() for "${argument}" is a value to compare a GUID field with (eq/ne/gt/ge/lt/le) — ` +
        'not an operand of a string, date or arithmetic function',
      { argument, received: (v as { _expr: string })._expr },
    )
  }
  // Not values: a missing variable or property, or a function / symbol passed
  // where its result was meant — written by `String(v)` they would reach 1С as text.
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
    throw new InvalidArgumentError(
      `Filter value for "${argument}" is ${v === undefined ? 'undefined' : `a ${typeof v}`}, not a value` +
        ' — pass null to compare with a null field',
      { argument, received: v },
    )
  }
  if (typeof v === 'object' && dslExpressions.has(v)) {
    const text = (v as { _expr: string })._expr
    return dslFilters.has(v) ? `(${text})` : text
  }
  try {
    const literal = formatScalarLiteral(v, ctx.serverTimezone, argument)
    if (literal !== undefined) return literal
    if (typeof v === 'object' && '_expr' in v) {
      throw new InvalidArgumentError(
        `Filter value for "${argument}" is an object with an "_expr" field that the filter DSL did not build — ` +
          'pass a scalar, or a field expression (f.<Field>) to compare with another field',
        { argument, received: v },
      )
    }
    return `'${String(v).replace(/'/g, "''")}'`
  } catch (cause) {
    if (cause instanceof ODataError) throw cause
    throw new InvalidArgumentError(`Filter value for "${argument}" cannot be read as a literal`, {
      argument,
      received: v,
      cause,
    })
  }
}

/** The literals `guid()` built — values for a comparison only. */
const guidLiterals = new WeakSet<object>()

/**
 * The operand of a comparison on a field of the declared type `propType`
 * (`undefined` — a computed expression, or a builder with no schema): a value
 * is written as that type takes it (`edm.ts` `literalOfType`) — a GUID string
 * `guid'…'`, a date-time (`OneCDateTime`, its wire text, a `Date`)
 * `datetime'…'`, a number bare, a string quoted — and a value of another kind
 * is an `InvalidArgumentError` rather than a filter 1С answers with no rows or
 * a 400 (a quoted `'…'` against a reference matches nothing, silently).
 * `guid()` is taken as is — unless the schema types the field other than
 * `Edm.Guid` (an `Edm.String` such as `Recorder`, which 1С fails to compare
 * with one). A field expression, `null` and an untyped operand go as
 * `formatLiteral` writes them, by the value's JS type.
 */
/** The type a computed numeric result (arithmetic, `round()`, `year()`, `datedifference()`…) compares as. */
const NUMERIC = 'Edm.Double'

function formatComparand(v: unknown, ctx: CompileContext, argument: string, propType: string | undefined): string {
  if (typeof v === 'object' && v !== null && guidLiterals.has(v)) {
    if (propType !== undefined && propType !== 'Edm.Guid') {
      throw new InvalidArgumentError(
        `guid() for "${argument}": the schema types this field other than Edm.Guid — compare it with a string`,
        { argument, received: (v as { _expr: string })._expr },
      )
    }
    return (v as { _expr: string })._expr
  }
  const expression = typeof v === 'object' && v !== null && dslExpressions.has(v)
  const notValue = v === undefined || typeof v === 'function' || typeof v === 'symbol'
  if (propType !== undefined && !expression && !notValue) {
    let literal: string | undefined
    try {
      literal = literalOfType(v, propType, ctx.serverTimezone, argument, `Filter value for "${argument}"`)
    } catch (cause) {
      if (cause instanceof ODataError) throw cause
      // Reading a value that is not the DSL's can fail on its own (a `toString` that throws, a revoked `Proxy`).
      throw new InvalidArgumentError(`Filter value for "${argument}" cannot be read as a literal`, {
        argument,
        received: v,
        cause,
      })
    }
    if (literal !== undefined) return literal
  }
  return formatLiteral(v, ctx, argument)
}

/**
 * A GUID literal for a filter value: `guid'…'`, as a field expression the DSL
 * built, so any comparison takes it as is. For an operand the DSL cannot type
 * from the schema — a computed expression (`cast()`), or a name the schema
 * does not type.
 *
 * @throws InvalidArgumentError — `value` is not a GUID in the 8-4-4-4-12 hex form.
 * @internal
 */
export function makeGuidLiteral(value: string): FieldExpr<Guid> {
  if (typeof value !== 'string' || !GUID_RE.test(value)) {
    throw new InvalidArgumentError('guid() takes a GUID in the 8-4-4-4-12 hex form', {
      argument: 'guid',
      received: value,
    })
  }
  const literal = dslExpression(Object.freeze({ _expr: `guid'${value}'` }))
  guidLiterals.add(literal)
  return literal as unknown as FieldExpr<Guid>
}

/**
 * The row schema of a tabular part `field` — what `any()`/`all()` give their
 * lambda's fields — resolved from its declared `Collection(<ns>.<Row>)` type
 * through the context's index with `schema-lookup.ts` — the same rule
 * `parser.ts` uses for the type of a nested value.
 * `undefined` for a field the proxy built with no schema (a builder with no
 * client), or for a row type the index does not hold.
 *
 * @internal
 */
export function rowSchemaOf(field: object, ctx: CompileContext): EntitySchema | undefined {
  return ctx.metadataIndex === undefined ? undefined : schemaOfRef(ctx.metadataIndex, fieldTypes.get(field))
}

/**
 * A chainable field expression: the branded `FieldExpr<V>` PLUS the operator
 * surface for `V`. This is what every chaining DSL method returns (e.g.
 * `f.Date.year()`, `f.Сумма.add(5)`) and what `FieldExprMap` property access
 * yields — so chains keep their operators and any expression can be passed
 * where a branded `FieldExpr<V>` is expected (`any`/`all`, operator args).
 *
 * @public
 */
export type ChainedFieldExpr<V> = FieldExpr<V> & FieldExprFor<V>

/**
 * Map of typed field-expression proxies for entity `T`. Property access yields
 * a branded, chainable expression whose method surface is narrowed by the
 * field's value type via `FieldExprFor`.
 *
 * @public
 */
export type FieldExprMap<T> = { [K in keyof T]-?: ChainedFieldExpr<T[K]> }

/**
 * Type-level operator surface for a field of value type `V`. Uses conditional
 * intersections so e.g. `string` exposes `startsWith` while `number` exposes
 * `add`/`gt` and so on. Always includes `BaseOps<V>` (eq/ne).
 *
 * The surface is read off `NonNullable<V>` as a whole, not distributed over
 * its union: a generated nullable field (`Сумма?: number | null`) has the
 * operators of `number`, a `Date | null` those of `Date`. A field expression
 * passed as an operand may be nullable too (`f.A.gt(f.Сумма)`). Numeric fields
 * — `number`, an `Edm.Int64` read as `bigint`, or either — share one family:
 * operands `number | bigint` or a numeric expression; arithmetic keeps the
 * field's own type (`bigint` for a `bigint` field) and its `null`.
 *
 * @public
 */
export type FieldExprFor<V> = BaseOps<V> &
  (IsOf<V, string> extends true ? StringOps & RefOps : object) &
  (IsOf<V, number | bigint> extends true ? NumberOps<NumericOf<V> | Extract<V, null>> : object) &
  (IsOf<V, OneCDateTime | Date> extends true ? DateOps : object) &
  (IsOf<V, boolean> extends true ? BooleanOps : object)

/**
 * Whether every non-null value of `V` is a `T` — `false` for a field that
 * holds nothing but `null` / `undefined`. Not distributive: `number | null`
 * reads as `number`, a mixed `string | number` as neither.
 */
type IsOf<V, T> = [NonNullable<V>] extends [never] ? false : [NonNullable<V>] extends [T] ? true : false

/** The numeric type arithmetic on a field of `V` yields: `bigint`, `number`, or — a field typed both — either. */
type NumericOf<V> = IsOf<V, bigint> extends true ? bigint : IsOf<V, number> extends true ? number : number | bigint

/** A field expression of type `T` as an operand — a nullable field included. */
type ExprOf<T> = FieldExpr<T | null | undefined>

/** An operand of a numeric operator: a `number` or `bigint`, or a numeric expression. */
type NumericOperand = number | bigint | ExprOf<number | bigint>

interface BaseOps<V> {
  /**
   * `<field> eq <v>`. `null` compares with a null field; `undefined` is no
   * value — an `InvalidArgumentError` (check a value that may be missing, a
   * field left out of `$select`, before the filter). A numeric field takes
   * any numeric operand (`number`, `bigint`, a numeric expression).
   */
  eq(v: V | ExprOf<V> | NumericExtra<V> | DateExtra<V>): FilterExpression
  /**
   * `<field> ne <v>`. `null` compares with a null field; `undefined` is no
   * value — an `InvalidArgumentError`. A numeric field takes any numeric
   * operand.
   */
  ne(v: V | ExprOf<V> | NumericExtra<V> | DateExtra<V>): FilterExpression
}

/** What a numeric field compares with beyond its own type. */
/** What else a date-time field compares with: a `Date`, a `OneCDateTime`, its wire text. */
type DateExtra<V> =
  IsOf<V, OneCDateTime | Date> extends true ? OneCDateTime | Date | string | ExprOf<OneCDateTime | Date> : never

type NumericExtra<V> = IsOf<V, number | bigint> extends true ? NumericOperand | DecimalText : never

/**
 * A number written as decimal text (`'12345678901234567.89'`) — compared with a numeric field exactly as written,
 * where a `number` would lose digits.
 */
type DecimalText = `${number}`

/** The `null` a field-expression operand brings into an arithmetic result. */
type NullOf<O> = O extends FieldExpr<infer C> ? Extract<C, null> : never

/**
 * Numeric operators; `R` is what arithmetic yields — the field's numeric type
 * and its `null`, plus the `null` of a nullable field-expression operand.
 */
interface NumberOps<R> {
  gt(v: NumericOperand | DecimalText): FilterExpression
  ge(v: NumericOperand | DecimalText): FilterExpression
  lt(v: NumericOperand | DecimalText): FilterExpression
  le(v: NumericOperand | DecimalText): FilterExpression
  add<O extends NumericOperand>(v: O): ChainedFieldExpr<R | NullOf<O>>
  sub<O extends NumericOperand>(v: O): ChainedFieldExpr<R | NullOf<O>>
  mul<O extends NumericOperand>(v: O): ChainedFieldExpr<R | NullOf<O>>
  div<O extends NumericOperand>(v: O): ChainedFieldExpr<R | NullOf<O>>
  round(): ChainedFieldExpr<R>
}

interface StringOps {
  gt(v: string | ExprOf<string>): FilterExpression
  ge(v: string | ExprOf<string>): FilterExpression
  lt(v: string | ExprOf<string>): FilterExpression
  le(v: string | ExprOf<string>): FilterExpression
  startsWith(v: string): FilterExpression
  endsWith(v: string): FilterExpression
  substringof(v: string): FilterExpression
  like(pattern: string): FilterExpression
  concat(other: string | ExprOf<string>): ChainedFieldExpr<string>
  substring(start: number, length?: number): ChainedFieldExpr<string>
}

/**
 * A date-time operand: a `OneCDateTime` (what a read gives), its wire text
 * (`YYYY-MM-DDTHH:mm:ss`), a `Date` (its clock in `serverTimezone`), or a
 * date-time expression.
 */
type DateOperand = OneCDateTime | Date | string | ExprOf<OneCDateTime | Date>

interface DateOps {
  gt(v: DateOperand): FilterExpression
  ge(v: DateOperand): FilterExpression
  lt(v: DateOperand): FilterExpression
  le(v: DateOperand): FilterExpression
  year(): ChainedFieldExpr<number>
  month(): ChainedFieldExpr<number>
  day(): ChainedFieldExpr<number>
  hour(): ChainedFieldExpr<number>
  minute(): ChainedFieldExpr<number>
  second(): ChainedFieldExpr<number>
  dayofweek(): ChainedFieldExpr<number>
  dayofyear(): ChainedFieldExpr<number>
  quarter(): ChainedFieldExpr<number>
  dateadd(
    unit: 'second' | 'minute' | 'hour' | 'day' | 'month' | 'quarter' | 'year',
    amount: number,
  ): ChainedFieldExpr<OneCDateTime>
  datedifference(
    other: DateOperand,
    unit: 'second' | 'minute' | 'hour' | 'day' | 'month' | 'quarter' | 'year',
  ): ChainedFieldExpr<number>
}

// biome-ignore lint/suspicious/noEmptyInterface: BaseOps eq/ne suffice
interface BooleanOps {}

/**
 * OData `isof` / `cast` operators on composite-typed string fields — the
 * canonical use case is the GUID-string half of a polymorphic-ref pair
 * (`<X>` + `<X>_Type`).
 *
 * Polymorphic-ref fields are typed as plain `string` (matching the EDMX wire
 * shape), so `FieldExprFor<V>` admits these operators on every `string` field
 * — the type system can't distinguish composite-typed strings from ordinary
 * ones. Calling `isof`/`cast` on a non-composite string is a server-side
 * error; caller responsibility.
 *
 * `cast()` here is typed `ChainedFieldExpr<string>` because polymorphic-ref
 * pairs are the only composite kind we surface as `string`. The 1С platform
 * also accepts `cast`/`isof` on other composite-typed attrs (e.g. composite-
 * numeric requisites) — those aren't reachable through this typed surface;
 * fall back to `raw(...)` if you need them.
 */
interface RefOps {
  isof(typeName: string): FilterExpression
  cast(typeName: string): ChainedFieldExpr<string>
}

/**
 * An integer argument of a DSL function — `substring`'s start and length,
 * `dateadd`'s amount, which 1С takes as integers only: a fraction, a non-finite
 * or a non-number value is an `InvalidArgumentError` here rather than a 400
 * from the server.
 */
function intLiteral(v: number, argument: string): string {
  if (!Number.isSafeInteger(v)) {
    throw new InvalidArgumentError(`"${argument}" must be an integer; received ${shownArgument(v)}`, {
      argument,
      received: v,
    })
  }
  return formatNumberLiteral(v, argument)
}

/**
 * An argument as the message shows it — never through `String()` on an object,
 * which untyped code may hand over with a `toString` that is not callable
 * (`{ toString: null }`) and so fail the message itself with a `TypeError`.
 */
function shownArgument(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 50 ? `${v.slice(0, 50)}…` : v)
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v)
  if (v === null || v === undefined) return String(v)
  return `${typeof v === 'object' ? 'an' : 'a'} ${typeof v}`
}

/** The units `dateadd` / `datedifference` take — the `DateOps` signature's list. */
const DATE_UNITS: ReadonlySet<unknown> = new Set(['second', 'minute', 'hour', 'day', 'month', 'quarter', 'year'])

/**
 * A `dateadd` / `datedifference` unit, written into the filter as is — so one
 * of `DATE_UNITS` only: the type admits no other, and untyped code passing
 * anything else gets an `InvalidArgumentError` rather than its text in `$filter`.
 */
function dateUnit(unit: unknown, argument: string): string {
  if (!DATE_UNITS.has(unit)) {
    throw new InvalidArgumentError(
      `Date unit for "${argument}" must be one of ${[...DATE_UNITS].join(', ')}; received ${typeof unit === 'string' ? `'${unit}'` : typeof unit}`,
      { argument, received: unit },
    )
  }
  return unit as string
}

/**
 * Build a FieldExpr-typed proxy. Every property access returns a wrapped
 * field expression with all method surfaces; TS narrowing via FieldExprFor<V>
 * controls which methods are visible at the type level. `schema` — the
 * entity's (or a tabular row's) where the query has one — gives each field its
 * declared type: whether its comparisons write a GUID string as `guid'…'`. A
 * path (`'Контрагент/Ref_Key'`, `'Договор/Document_X/Ref_Key'`) is typed by the
 * schema its segments lead to — a navigation's target, a tabular part's rows,
 * a composite reference's type.
 *
 * @internal
 */
export function makeFieldProxy<T>(
  prefix: string,
  ctx: CompileContext,
  schema?: EntitySchema,
  rowsPath = '',
): FieldExprMap<T> {
  return new Proxy({} as FieldExprMap<T>, {
    get(_, key) {
      if (typeof key !== 'string') return undefined
      if (key === '_expr' || key === '_phantom' || key === '_ctx') return undefined
      const propType = fieldType(ctx, schema, key)
      const field = wrapField<unknown>(prefix + key, ctx, propType)
      if (propType !== undefined) fieldTypes.set(field, propType)
      // Its path from the query's rows, written down for the check before the request.
      const path = rowsPath + key
      fieldPaths.set(field, path)
      ctx.fields?.push({ path })
      return field
    },
  })
}

/**
 * The field proxy of a lambda (`any()` / `all()`) over the collection `field`,
 * its variable `id`: fields of the collection's rows, written `<id>/<Field>`.
 * The collection is written down as one — a tabular part, by the check
 * before the request — and the lambda's fields by their path from the
 * query's rows through it.
 *
 * @internal
 */
export function lambdaFieldProxy(field: object, ctx: CompileContext, id: string): FieldExprMap<unknown> {
  const path = fieldPaths.get(field)
  // A collection the proxy did not name (a computed expression) has no path: its rows' fields are not written down.
  if (path === undefined)
    return makeFieldProxy<unknown>(`${id}/`, { ...ctx, fields: undefined }, rowSchemaOf(field, ctx))
  ctx.fields?.push({ path, collection: true })
  return makeFieldProxy<unknown>(`${id}/`, ctx, rowSchemaOf(field, ctx), `${path}/`)
}

/**
 * The declared type of the field `key` names from `schema` — a property, or the
 * last segment of a path its other segments lead to — else `undefined`.
 */
function fieldType(ctx: CompileContext, schema: EntitySchema | undefined, key: string): string | undefined {
  const segments = key.split('/')
  const last = segments.pop() as string
  let owner = schema
  if (segments.length > 0) {
    owner = ctx.metadataIndex === undefined ? undefined : schemaOfPathSegments(ctx.metadataIndex, schema, segments)
  }
  return owner !== undefined && Object.hasOwn(owner.properties, last) ? owner.properties[last]?.type : undefined
}

function wrapField<V>(
  expr: string,
  ctx: CompileContext,
  propType?: string,
): FieldExprFor<V> & FieldExpr<V> & { _ctx: CompileContext } {
  // A field holding a GUID writes a string operand as `guid'…'`; a computed
  // expression (`cast()`, arithmetic, functions) is of unknown kind and never does.
  const comparand = (v: unknown) => formatComparand(v, ctx, expr, propType)
  // Each arithmetic operation in its own parentheses: OData binds mul/div
  // tighter than add/sub, so a chain written bare — `A add 1 mul 2` — would not
  // compute what the calls say, `(A add 1) mul 2`.
  // A numeric result compares as a number: a decimal text against it is written bare, never quoted.
  const arithmetic = (op: 'add' | 'sub' | 'mul' | 'div', v: unknown) =>
    wrapField<number>(`(${expr} ${op} ${formatLiteral(v, ctx, expr)})`, ctx, NUMERIC)
  // Frozen: a registered expression's text cannot be swapped after the fact.
  const f = dslExpression(
    Object.freeze({
      _expr: expr,
      _ctx: ctx,
      eq: (v: unknown) => makeFilter(`${expr} eq ${comparand(v)}`),
      ne: (v: unknown) => makeFilter(`${expr} ne ${comparand(v)}`),
      gt: (v: unknown) => makeFilter(`${expr} gt ${comparand(v)}`),
      ge: (v: unknown) => makeFilter(`${expr} ge ${comparand(v)}`),
      lt: (v: unknown) => makeFilter(`${expr} lt ${comparand(v)}`),
      le: (v: unknown) => makeFilter(`${expr} le ${comparand(v)}`),
      startsWith: (v: string) => makeFilter(`startswith(${expr}, ${formatLiteral(v, ctx, expr)})`),
      endsWith: (v: string) => makeFilter(`endswith(${expr}, ${formatLiteral(v, ctx, expr)})`),
      substringof: (v: string) => makeFilter(`substringof(${formatLiteral(v, ctx, expr)}, ${expr})`),
      like: (pat: string) => makeFilter(`like(${expr}, ${formatLiteral(pat, ctx, expr)})`),
      concat: (other: unknown) => wrapField<string>(`concat(${expr}, ${formatLiteral(other, ctx, expr)})`, ctx),
      substring: (start: number, length?: number) => {
        const s = intLiteral(start, `${expr}:substring.start`)
        const inner =
          length !== undefined
            ? `substring(${expr}, ${s}, ${intLiteral(length, `${expr}:substring.length`)})`
            : `substring(${expr}, ${s})`
        return wrapField<string>(inner, ctx)
      },
      add: (v: unknown) => arithmetic('add', v),
      sub: (v: unknown) => arithmetic('sub', v),
      mul: (v: unknown) => arithmetic('mul', v),
      div: (v: unknown) => arithmetic('div', v),
      round: () => wrapField<number>(`round(${expr})`, ctx, NUMERIC),
      year: () => wrapField<number>(`year(${expr})`, ctx, NUMERIC),
      month: () => wrapField<number>(`month(${expr})`, ctx, NUMERIC),
      day: () => wrapField<number>(`day(${expr})`, ctx, NUMERIC),
      hour: () => wrapField<number>(`hour(${expr})`, ctx, NUMERIC),
      minute: () => wrapField<number>(`minute(${expr})`, ctx, NUMERIC),
      second: () => wrapField<number>(`second(${expr})`, ctx, NUMERIC),
      dayofweek: () => wrapField<number>(`dayofweek(${expr})`, ctx, NUMERIC),
      dayofyear: () => wrapField<number>(`dayofyear(${expr})`, ctx, NUMERIC),
      quarter: () => wrapField<number>(`quarter(${expr})`, ctx, NUMERIC),
      dateadd: (unit: string, amount: number) =>
        wrapField<OneCDateTime>(
          `dateadd(${expr}, '${dateUnit(unit, `${expr}:dateadd.unit`)}', ${intLiteral(amount, `${expr}:dateadd.amount`)})`,
          ctx,
          // A date-time still: a value compared with it is written `datetime'…'`.
          'Edm.DateTime',
        ),
      datedifference: (other: unknown, unit: string) =>
        wrapField<number>(
          `datedifference(${expr}, ${formatComparand(other, ctx, expr, 'Edm.DateTime')}, '${dateUnit(unit, `${expr}:datedifference.unit`)}')`,
          ctx,
          NUMERIC,
        ),
      isof: (typeName: string) => makeFilter(`isof(${expr}, ${formatLiteral(typeName, ctx, expr)})`),
      cast: (typeName: string) => wrapField<string>(`cast(${expr}, ${formatLiteral(typeName, ctx, expr)})`, ctx),
    }),
  )
  return f as unknown as FieldExprFor<V> & FieldExpr<V> & { _ctx: CompileContext }
}

/**
 * Compile a filter callback into its OData V3 string. Used by V3QueryBuilder
 * and tests.
 *
 * @internal
 */
export function compileFilter<T>(serverTimezone: string, fn: (f: FieldExprMap<T>) => FilterExpression): string {
  const ctx: CompileContext = { serverTimezone, lambdaCounter: { value: 0 } }
  const f = makeFieldProxy<T>('', ctx)
  return fn(f)._expr
}
