import { ConsistencyError, InvalidArgumentError } from '../errors.js'
import { parseOptsFor, parseV3Collection, parseV3Count } from '../parser.js'
import { assertPositiveInt, QueryBuilder } from '../query/builder.js'
import { filterFieldsOf, staleFilterField } from '../query/filter-internal.js'
import { checkQueryNames, requirePathSchema } from '../query/schema-check.js'
import { readFormat, wireSelect } from '../read-format.js'
import { buildV3CollectionUrl, buildV3CountUrl } from '../url-builder.js'
import type { EntitySchema, MetadataIndex } from '../validate.js'
import type { RequestOptions } from './options.js'
import { type ODataV3Client, readReply, type SchemaView, schemaView } from './v3-client.js'

/**
 * V3-aware QueryBuilder subclass. Adds terminal methods (get/raw/count/stream).
 */
export class V3QueryBuilder<T> extends QueryBuilder<T> {
  constructor(
    entitySet: string,
    private readonly client: ODataV3Client<unknown>,
  ) {
    super(entitySet, client.serverTimezone)
  }

  /**
   * The schema of the rows the query reads, for `filter()`'s field types — the
   * entity set's, or a virtual table's row type (`Register_X/SliceLast()`,
   * #300). A path the index holds no type for is refused here, at `filter()`
   * (`requirePathSchema`). Own keys only: an inherited name (`constructor`) is
   * no set and no schema.
   *
   * @internal
   */
  protected override filterSchema(): { metadataIndex: MetadataIndex; entity: EntitySchema } {
    const metadataIndex = this.client.metadataIndex
    return { metadataIndex, entity: requirePathSchema(metadataIndex, this.entitySet).schema }
  }

  /** Execute the query and return parsed `{ value, count?, odataMetadata }`. */
  async get(opts: RequestOptions = {}): Promise<{ odataMetadata: string; value: T[]; count?: number }> {
    return this._getAt(schemaView(this.client), opts)
  }

  /**
   * `get()` by the snapshot `at`: the request is built, and its reply read, by
   * it — one call's, or one `stream()`'s for all its pages.
   *
   * @internal
   */
  async _getAt(at: SchemaView, opts: RequestOptions): Promise<{ odataMetadata: string; value: T[]; count?: number }> {
    return (await this._readAt(at, opts)).value
  }

  /**
   * `_getAt`, with the view the reply was read by — `at`, or the snapshot a
   * refresh for this reply brought (`readReply`, #370), which a stream's next
   * page is built by. `offset` — a stream page's `$skip`, put on a
   * `SchemaMismatchError`.
   *
   * @internal
   */
  async _readAt(
    at: SchemaView,
    opts: RequestOptions,
    offset?: number,
  ): Promise<{ value: { odataMetadata: string; value: T[]; count?: number }; at: SchemaView }> {
    const { select, format } = queryWire(at, this)
    const url = buildV3CollectionUrl(this.client.baseUrl, this, format, select)
    const raw = await this.client.transportGet(url, opts, format)
    return readReply(
      this.client,
      at,
      this.entitySet,
      raw.scrub,
      (view) => parseV3Collection<T>(raw.body, parseOptsFor(view, this.entitySet, raw.scrub)),
      { offset, signal: opts.signal },
    )
  }

  /** Escape hatch — return native `Response` without parsing. */
  async raw(opts: RequestOptions = {}): Promise<Response> {
    // Its reply is not read, but its path and names are checked as every query's are.
    checkedRoot(schemaView(this.client), this, true)
    const url = buildV3CollectionUrl(this.client.baseUrl, this)
    return this.client.transportFetch(url, opts)
  }

  /**
   * Standalone count via the `/$count` endpoint, with the query's `$filter`,
   * `$select` and `$expand` (#215); `top` / `skip` / `orderBy` / `withCount()`
   * are ignored. 1С counts the rows as it would roll them up by that
   * `$select` — on a register virtual table in the path
   * (`AccumulationRegister_X/Balance`) that is one row per selected set of
   * dimensions. Where 1С returns those rows un-rolled (seen on production УТ
   * 11.x bases), the count is below the number of rows `get()` returns. A
   * `$select` 1С rejects fails the count as it fails `get()` — a navigation
   * path in it needs its `expand()`.
   */
  async count(opts: RequestOptions = {}): Promise<number> {
    const at = schemaView(this.client)
    const index = at.metadataIndex
    const { schema } = checkedRoot(at, this, false)
    const url = buildV3CountUrl(
      this.client.baseUrl,
      this,
      wireSelect(index, schema, this.state.select, this.state.expand),
    )
    const raw = await this.client.transportGet(url, opts)
    return parseV3Count(raw.body, raw.scrub)
  }

  /**
   * The rows of the query one by one — {@link pages} flattened: the same
   * requests, the same rules, the same errors.
   *
   * @throws {InvalidArgumentError} on first `.next()` if `opts.pageSize` is not a positive integer, or a
   * `consistency: 'checked'` read cannot be made (see {@link PageOptions.consistency}).
   */
  async *stream(opts: PageOptions = {}): AsyncGenerator<T> {
    for await (const page of this.#pages(opts, 'stream')) yield* page
  }

  /**
   * The rows of the query page by page — each page an array of the rows one
   * request brought, never empty.
   *
   * - The read ends on an **empty** page only: a page shorter than `pageSize`
   *   is no end — 1С may return one mid-set — so the read takes one request
   *   more, for the empty page. The next page's `$skip` is the last one's plus
   *   the rows it brought.
   * - `.top(N)` caps the rows read (the last request asks for what is left; no
   *   request past the N-th row); `.skip(K)` is where the read starts.
   *   `withCount()` is not sent with the pages: by the 1С documentation it makes
   *   1С ignore `$skip` / `$top`.
   * - `pageSize` (default 100) is the rows asked per request; `timeout` is per
   *   request, `signal` the budget of the whole read.
   *
   * Every page is built and read by the schema the client held at the first
   * `.next()`: a refresh landing mid-read reaches the next read, not this one
   * — save one a page's own reply asked for (a field the schema did not
   * declare, read again by the refreshed schema, #370): the pages after it are
   * built and read by that one. A page whose reply the refresh did not settle
   * ends the read with a `SchemaMismatchError` carrying the page's `offset`
   * (its `$skip`); the pages before it were handed out.
   *
   * With `consistency: 'checked'` the read is checked whole — see
   * {@link PageOptions.consistency}.
   *
   * @throws {InvalidArgumentError} on first `.next()` if `opts.pageSize` is not a positive integer, or a
   * `consistency: 'checked'` read cannot be made.
   */
  async *pages(opts: PageOptions = {}): AsyncGenerator<T[]> {
    yield* this.#pages(opts, 'pages')
  }

  async *#pages(opts: PageOptions, method: 'stream' | 'pages'): AsyncGenerator<T[]> {
    const pageSize = opts.pageSize ?? 100
    assertPositiveInt(pageSize, `${method}({ pageSize })`)
    if (opts.consistency !== undefined && opts.consistency !== 'checked') {
      throw new InvalidArgumentError(`${method}({ consistency }) takes 'checked' or nothing`, {
        argument: 'consistency',
        received: opts.consistency,
      })
    }
    const userTop = this.state.top
    const userSkip = this.state.skip ?? 0
    // One snapshot of the schema for the read: every page is built and read by it, so a refresh landing
    // mid-read neither stops it nor reads its pages two ways — save one a page's reply asked for (a field the
    // schema did not declare, #370): the pages after it are built and read by that one.
    let at = schemaView(this.client)
    const checked = opts.consistency === 'checked' ? consistencyPlan(at, this) : undefined
    if (userTop === 0) return
    const callOpts: RequestOptions = {
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
    }
    const tally = checked === undefined ? undefined : await this.#countBefore(at, callOpts, userTop, userSkip)

    let received = 0
    let offset = userSkip
    while (true) {
      const remaining = userTop !== undefined ? userTop - received : undefined
      if (remaining !== undefined && remaining <= 0) break
      const thisPageSize = remaining !== undefined ? Math.min(pageSize, remaining) : pageSize
      const q = new V3QueryBuilder<T>(this.entitySet, this.client)._cloneState(this).top(thisPageSize).skip(offset)
      delete q.state.inlineCount
      if (checked !== undefined) q.state.orderBy = checked.orderBy
      const read = await q._readAt(at, callOpts, offset)
      at = read.at
      const rows = read.value.value
      if (rows.length === 0) break
      // Defensive cap: a server that ignores $top must not take the read past `.top()`.
      let page = remaining !== undefined && rows.length > remaining ? rows.slice(0, remaining) : rows
      received += page.length
      offset += page.length
      if (checked !== undefined && tally !== undefined) page = tally.take(page, checked.key)
      if (page.length > 0) yield page
    }
    if (tally !== undefined) tally.settle(await this.#count(at, callOpts))
  }

  /** The set's `$count` for a checked read — its `$filter` alone, no `$select` / `$expand` (#376). */
  async #count(at: SchemaView, opts: RequestOptions): Promise<number> {
    const q = new V3QueryBuilder<T>(this.entitySet, this.client)
    if (this.state.filter !== undefined) q.state.filter = this.state.filter
    checkedRoot(at, q, false)
    const raw = await this.client.transportGet(buildV3CountUrl(this.client.baseUrl, q), opts)
    return parseV3Count(raw.body, raw.scrub)
  }

  /** The tally of a checked read, its `$count` taken before the first page. */
  async #countBefore(at: SchemaView, opts: RequestOptions, top: number | undefined, skip: number): Promise<Tally> {
    return new Tally(this.entitySet, await this.#count(at, opts), top, skip)
  }

  /** @internal */
  _cloneState(other: V3QueryBuilder<T>): this {
    Object.assign(this.state, other.state)
    return this
  }
}

/**
 * Options of `stream()` / `pages()`.
 *
 * @public
 */
export interface PageOptions extends RequestOptions {
  /** The rows asked per request — a positive integer; default 100. */
  pageSize?: number
  /**
   * `'checked'` — read the set whole, or fail (#376): 1С pages only by offset
   * (no keyset — `Ref_Key gt guid'…'` answers 500), and an offset read of a set
   * written meanwhile skips or repeats rows. Checked, the read:
   *
   * - is ordered by the key of its rows (`EntitySchema.key`) — by the key's
   *   fields in EDMX order where the query has no `orderBy()`; an `orderBy()`
   *   of its own must name every key field (in any place, either direction),
   *   which makes the order total — else an `InvalidArgumentError` before any
   *   request. A `select()` must name every key field too;
   * - takes the set's `$count` (its `$filter`, no `$select` / `$expand`) before
   *   the first page and after the last;
   * - drops a row whose key was on the page before (a row written before the
   *   cursor shifts the rest one on);
   * - fails with a {@link ConsistencyError} where the counts differ, or the
   *   rows handed out are not what the window held — `min(top, counted − skip)`
   *   with the query's `.top()` / `.skip()` — after the last page, or as soon as
   *   more rows than that were handed out.
   *
   * A path whose rows have no key — a register's virtual table
   * (`AccumulationRegister_X/Balance()`), a path into a tabular part — is an
   * `InvalidArgumentError` before any request: read it unchecked, or read the
   * register's records set (`<Reg>_RecordType`).
   *
   * **Cost.** Two `$count` requests per read, and each page ordered by the
   * key: 1С sorts the whole set for every page. Measured on УТ 11.5 (a test
   * base, 2026-12-05): `$count` 0.05–0.11 s; a page of an accumulation
   * register's `_RecordType` (30 000 records) 0.46 s unordered, about 2.3–2.7 s
   * ordered by its key whatever the page's size — on a large set take a large
   * `pageSize`. A register's record sets (`Recorder`, `Recorder_Type`) sorted
   * in 0.18 s.
   */
  consistency?: 'checked'
}

/** How a checked read goes: the key of its rows and the `$orderby` it sends. */
interface ConsistencyPlan {
  key: readonly string[]
  orderBy: { field: string; dir: 'asc' | 'desc' }[]
}

/**
 * The plan of a `consistency: 'checked'` read of `q` by the snapshot `at` —
 * refused before any request where its rows have no key, its `orderBy()`
 * leaves a key field out, or its `select()` does.
 */
function consistencyPlan(at: SchemaView, q: V3QueryBuilder<unknown>): ConsistencyPlan {
  const { schema } = checkedRoot(at, q, true)
  const key = schema.key
  if (key === undefined || key.length === 0) {
    throw new InvalidArgumentError(
      `consistency 'checked' needs the key of the rows, and those of ${JSON.stringify(q.entitySet)} have none in the schema (a virtual table's, a tabular part's) — read it unchecked, or read the register's records set (<Reg>_RecordType)`,
      { argument: 'consistency', received: q.entitySet },
    )
  }
  const own = q.state.orderBy ?? []
  const ordered = new Set(own.map((o) => o.field.trim()))
  const unordered = key.filter((k) => !ordered.has(k))
  if (own.length > 0 && unordered.length > 0) {
    throw new InvalidArgumentError(
      `consistency 'checked' reads by offset, which holds only in a total order: the orderBy() of ${JSON.stringify(q.entitySet)} must name every key field — ${key.join(', ')} — and leaves out ${unordered.join(', ')}`,
      { argument: 'orderBy', received: own.map((o) => o.field) },
    )
  }
  const selected = (q.state.select ?? [])
    .flatMap((n) => n.split(','))
    .map((n) => n.trim())
    .filter((n) => n !== '')
  if (selected.length > 0 && !selected.includes('*') && !selected.includes('**')) {
    const missing = key.filter((k) => !selected.includes(k))
    if (missing.length > 0) {
      throw new InvalidArgumentError(
        `consistency 'checked' drops duplicates by the key: the select() of ${JSON.stringify(q.entitySet)} must name every key field — ${key.join(', ')} — and leaves out ${missing.join(', ')}`,
        { argument: 'select', received: q.state.select },
      )
    }
  }
  return {
    key,
    orderBy: own.length > 0 ? own.map((o) => ({ ...o })) : key.map((field) => ({ field, dir: 'asc' as const })),
  }
}

/**
 * The count of a checked read: the rows handed out, the duplicates dropped —
 * by the keys of the page before — and the check against the window.
 */
class Tally {
  readonly #entitySet: string
  readonly #counted: number
  readonly #expected: number
  #distinct = 0
  #duplicates = 0
  #before = new Set<string>()

  constructor(entitySet: string, counted: number, top: number | undefined, skip: number) {
    this.#entitySet = entitySet
    this.#counted = counted
    this.#expected = Math.min(top ?? Number.POSITIVE_INFINITY, Math.max(0, counted - skip))
  }

  /** `page` without the rows whose key the page before carried; past the window — a `ConsistencyError`. */
  take<R>(page: R[], key: readonly string[]): R[] {
    const keys = new Set<string>()
    const kept: R[] = []
    for (const row of page) {
      const k = keyOfRow(row, key)
      if (this.#before.has(k) || keys.has(k)) {
        this.#duplicates++
        continue
      }
      keys.add(k)
      kept.push(row)
    }
    this.#before = keys
    this.#distinct += kept.length
    if (this.#distinct > this.#expected) throw this.#error(undefined)
    return kept
  }

  /** The check after the last page, by the `$count` taken then. */
  settle(countedAfter: number): void {
    if (countedAfter !== this.#counted || this.#distinct !== this.#expected) throw this.#error(countedAfter)
  }

  #error(countedAfter: number | undefined): ConsistencyError {
    const after = countedAfter === undefined ? 'the read stopped early' : `$count after ${countedAfter}`
    return new ConsistencyError(
      `The read of ${JSON.stringify(this.#entitySet)} is not consistent — the set changed while it was read: $count before ${this.#counted}, ${after}; ${this.#distinct} distinct rows handed out, ${this.#expected} expected, ${this.#duplicates} duplicates dropped. The rows handed out stand as read: read again, or refuse them`,
      {
        entitySet: this.#entitySet,
        counted: this.#counted,
        countedAfter,
        distinct: this.#distinct,
        duplicates: this.#duplicates,
        expected: this.#expected,
      },
    )
  }
}

/** A row's key as one text — its key fields' values in order, each as its JSON (a `bigint`, a `OneCDateTime` by its text). */
function keyOfRow(row: unknown, key: readonly string[]): string {
  const r = (row ?? {}) as Record<string, unknown>
  return JSON.stringify(
    key.map((k) => {
      const v = Object.hasOwn(r, k) ? r[k] : undefined
      return typeof v === 'bigint' || (typeof v === 'object' && v !== null) ? String(v) : (v ?? null)
    }),
  )
}

/**
 * What a query sends and reads in, by the set's schema: its `$select` on the
 * wire — a ValueStorage's base as its two halves (#286), `undefined` to send it
 * as given — and its JSON format, read off that same `$select` —
 * `minimalmetadata` where the reply carries a ValueStorage, whose `_Type` 1С
 * withholds in `nometadata` (#289). `raw()` takes neither: its caller reads the
 * request it always sent.
 */
function queryWire(
  at: SchemaView,
  q: V3QueryBuilder<unknown>,
): { select: readonly string[] | undefined; format: string } {
  const index = at.metadataIndex
  const { schema } = checkedRoot(at, q, true)
  const select = wireSelect(index, schema, q.state.select, q.state.expand)
  return { select, format: readFormat(index, schema, { select: select ?? q.state.select, expand: q.state.expand }) }
}

/**
 * The schema of the rows `q` reads, its names checked against it — the path
 * (`requirePathSchema`), then the `$select`, `$expand` and filter fields the
 * request sends, and its `$orderby` where it sends one (not `count()`'s
 * `/$count`) — by the one index the request is built with.
 */
function checkedRoot(
  at: SchemaView,
  q: V3QueryBuilder<unknown>,
  orderBy: boolean,
): { typeName: string; schema: EntitySchema } {
  const index = at.metadataIndex
  const root = requirePathSchema(index, q.entitySet, at.loadedAt)
  checkQueryNames(
    index,
    q.entitySet,
    root,
    {
      select: q.state.select,
      expand: q.state.expand,
      orderBy: orderBy ? q.state.orderBy : undefined,
      filter: filterFieldsOf(q.state.filter),
    },
    at.loadedAt,
  )
  // A field whose literals `filter()` wrote by another type than this schema gives it (`Edm.Guid` now, a string
  // then; `Edm.Int64` now, `Edm.Double` then) — would go with a literal written or checked for that type: built
  // again, it is written, or refused, by this one.
  const stale = staleFilterField(index, root.schema, filterFieldsOf(q.state.filter))
  if (stale !== undefined) {
    throw new InvalidArgumentError(
      `The filter of ${JSON.stringify(q.entitySet)} was built by another schema than the one now held: ${JSON.stringify(stale)} is typed otherwise there, and its value was written for that — build the filter again (call filter() anew)`,
      { argument: 'filter', received: stale },
    )
  }
  return root
}
