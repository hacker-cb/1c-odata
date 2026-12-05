import { InvalidArgumentError } from '../errors.js'
import type { EntitySchema, MetadataIndex } from '../validate.js'
import {
  asCondition,
  type CompileContext,
  type FieldExprMap,
  type FilterExpression,
  makeFieldProxy,
  noteFilterFields,
} from './filter-internal.js'
import type { FilterFieldUse } from './schema-check.js'

/**
 * Internal accumulated state of a query. Public for inspection by V3 url-builder
 * (which translates this into the wire URL).
 * @public
 */
export interface QueryState {
  filter?: FilterExpression
  select?: string[]
  expand?: string[]
  orderBy?: { field: string; dir: 'asc' | 'desc' }[]
  top?: number
  skip?: number
  inlineCount?: boolean
}

/**
 * Validate a non-negative integer setter argument. Throws `InvalidArgumentError`
 * with a clear message that names the parameter and shows the rejected value.
 *
 * Used by `.top()` and `.skip()` setters.
 *
 * @internal
 */
export function assertNonNegativeInt(value: number, paramName: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new InvalidArgumentError(`Invalid ${paramName}: must be a non-negative integer`, {
      argument: paramName,
      received: value,
    })
  }
}

/**
 * Validate a positive integer (>=1) argument. Same shape as
 * `assertNonNegativeInt` but rejects 0 too.
 *
 * Used by `stream({ pageSize })` to guard against infinite-loop pageSize=0.
 *
 * @internal
 */
export function assertPositiveInt(value: number, paramName: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new InvalidArgumentError(`Invalid ${paramName}: must be a positive integer`, {
      argument: paramName,
      received: value,
    })
  }
}

/**
 * Fluent query builder. Generic `T` is the expected entity shape; field names
 * in `filter` / `select` / `orderBy` autocomplete from `T`. Without `T`, falls
 * back to `Record<string, unknown>` and accepts any string.
 *
 * Terminals (`.get()`, `.raw()`, `.count()`, `.stream()`) live on the V3
 * subclass — this base only accumulates state.
 *
 * @public
 */
export class QueryBuilder<T = Record<string, unknown>> {
  readonly entitySet: string
  readonly state: QueryState = {}
  protected readonly serverTimezone: string

  constructor(entitySet: string, serverTimezone: string) {
    this.entitySet = entitySet
    this.serverTimezone = serverTimezone
  }

  /**
   * Apply a `$filter` expression. Builder receives a typed field-proxy for
   * `T`: write `f.Code.eq('X')` / `f.Сумма.gt(100)` etc. Combinators
   * (`and`/`or`/`not`/`any`/`all`/`raw`) live in the `@1c-odata/client/filter`
   * subpath. Date values are formatted in the server's IANA timezone so filter
   * literals match the server's wall-clock interpretation.
   *
   * Every field the callback names — `f.Код`, a path `f['Контрагент/Наименование']`,
   * a lambda's field of a tabular part — is checked against the client's
   * current schema when the query is sent (`get()` / `count()` / `stream()` /
   * `raw()`), before the request: one the schema does not hold is an
   * `UnknownSchemaNameError` (`place: 'filter'`) with similar names, and
   * nothing goes to 1С. A `raw()` expression is not checked. A precise `<T>`
   * (a row type of your own) catches a typo at compile time already.
   *
   * A string compared with a field holding a GUID is written `guid'…'`, as 1С
   * needs it: a field the client's `MetadataIndex` types `Edm.Guid` — by name,
   * or at the end of a path (`'Контрагент/Ref_Key'`). Such a string must have
   * the GUID form (`InvalidArgumentError` otherwise); for a computed operand
   * use `guid()` from `@1c-odata/client/filter`.
   *
   * The callback must return a filter expression. Anything else is an
   * `InvalidArgumentError`, and a filter set before stays as it was — where
   * `undefined` from untyped code (`.filter((f) => build?.(f))`) used to drop
   * that filter and send the request over the whole set. To query without a
   * filter, build a new query.
   */
  filter(fn: (f: FieldExprMap<T>) => FilterExpression): this {
    const schema = this.filterSchema()
    const ctx: CompileContext = {
      serverTimezone: this.serverTimezone,
      lambdaCounter: { value: 0 },
      metadataIndex: schema?.metadataIndex,
      fields: [],
    }
    const f = makeFieldProxy<T>('', ctx, schema?.entity)
    // Checked before it is stored: a filter set before stays as it was.
    const filter = asCondition(fn(f), 'filter() callback result')
    // The fields it used, for the check against the schema the request goes with.
    noteFilterFields(filter, ctx.fields as FilterFieldUse[])
    this.state.filter = filter
    return this
  }

  /**
   * The schema `filter()` reads field types from — the entity set's in the
   * client's `MetadataIndex`. None here; the V3 builder supplies it.
   *
   * @internal
   */
  protected filterSchema(): { metadataIndex: MetadataIndex; entity: EntitySchema } | undefined {
    return undefined
  }

  /**
   * Comma-separated `$select`. `'**'` excludes tabular parts (1С extension).
   * `'*'` is all properties (incl. tabular — large for documents). No fields
   * (`select(...[])`, or blank names only) sends no `$select` — all
   * properties, as 1С reads an empty `$select=` too.
   *
   * With a `MetadataIndex` the `$select` `get()` / `count()` / `stream()` send
   * (not `raw()`, which sends it as given) is adjusted to what 1С reads: a
   * ValueStorage `<X>` goes as its halves `<X>_Base64Data`, `<X>_Type`, and an
   * `expand()` through a reference of composite type (`Договор/Document_X/…`)
   * adds the reference's `Договор_Type` where the selection leaves it out — the
   * row's word on the type of the entity under `Договор_Expanded` (#302).
   *
   * Each name is checked against the client's current schema when the query is
   * sent, before the request (`UnknownSchemaNameError`, `place: '$select'`) — see
   * `filter()`.
   */
  select<K extends keyof T & string>(...fields: (K | '*' | '**')[]): this {
    this.state.select = fields as string[]
    return this
  }

  /**
   * Sugar for `.select('**')` — exclude inline tabular parts. Critical for
   * documents (without it, single doc may be 64+ KB; with it, ~5 KB).
   */
  headersOnly(): this {
    this.state.select = ['**']
    return this
  }

  /**
   * `$expand` navigation properties (comma-separated server-side). Stacks
   * across calls — an empty call adds nothing and removes nothing; while no
   * property is listed, no `$expand` is sent.
   *
   * Each name is checked against the client's current schema when the query is
   * sent, before the request (`UnknownSchemaNameError`, `place: '$expand'`) — see
   * `filter()`.
   */
  expand<K extends keyof T & string>(...props: K[]): this {
    this.state.expand = (this.state.expand ?? []).concat(props as string[])
    return this
  }

  /**
   * `$orderby` with optional direction. Stacks across calls.
   *
   * Each name is checked against the client's current schema when the query is
   * sent, before the request (`UnknownSchemaNameError`, `place: '$orderby'`) — see
   * `filter()`.
   */
  orderBy<K extends keyof T & string>(field: K, dir: 'asc' | 'desc' = 'asc'): this {
    this.state.orderBy = (this.state.orderBy ?? []).concat({ field, dir })
    return this
  }

  /** `$top=N`. Throws `InvalidArgumentError` if `n` is not a non-negative integer. */
  top(n: number): this {
    assertNonNegativeInt(n, '.top()')
    this.state.top = n
    return this
  }

  /** `$skip=N`. Throws `InvalidArgumentError` if `n` is not a non-negative integer. */
  skip(n: number): this {
    assertNonNegativeInt(n, '.skip()')
    this.state.skip = n
    return this
  }

  /**
   * Add `$inlinecount=allpages` so response includes `odata.count` (string in
   * 1С, library parses to `number`).
   *
   * Caveat: by the 1С 8.3.27 documentation, `$inlinecount` makes 1С ignore
   * `$skip` / `$top`, returning the collection from its start. On the bases
   * checked so far 1С honours the paging; where it must not depend on the
   * platform, page without `withCount()` and take the total from `.count()`
   * (`/$count` with the same `$filter`, `$select` and `$expand`) instead.
   */
  withCount(): this {
    this.state.inlineCount = true
    return this
  }
}
