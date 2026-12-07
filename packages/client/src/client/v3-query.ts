import { createHash } from 'node:crypto'
import { ConsistencyError, type ConsistencyReason, InvalidArgumentError, ParseError } from '../errors.js'
import { setOwn } from '../own-key.js'
import { parseOptsFor, parseV3Collection, parseV3Count } from '../parser.js'
import { assertPositiveInt, QueryBuilder } from '../query/builder.js'
import { filterFieldsOf, staleFilterField } from '../query/filter-internal.js'
import { checkQueryNames, requirePathSchema } from '../query/schema-check.js'
import { readFormat, wireSelect } from '../read-format.js'
import { isCompositeReference, readPathParts } from '../schema-lookup.js'
import { buildV3CollectionUrl, buildV3CountUrl } from '../url-builder.js'
import type { EntitySchema, MetadataIndex } from '../validate.js'
import { type CallOptions, callOptions, type RequestOptions } from './options.js'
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
  async get(opts?: RequestOptions): Promise<{ odataMetadata: string; value: T[]; count?: number }> {
    const call = callOptions(opts)
    return this._getAt(schemaView(this.client), call)
  }

  /**
   * `get()` by the snapshot `at`: the request is built, and its reply read, by
   * it — one call's, or one `stream()`'s for all its pages.
   *
   * @internal
   */
  async _getAt(at: SchemaView, opts: CallOptions): Promise<{ odataMetadata: string; value: T[]; count?: number }> {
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
    opts: CallOptions,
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
  async raw(opts?: RequestOptions): Promise<Response> {
    const call = callOptions(opts)
    // Its reply is not read, but its path and names are checked as every query's are.
    checkedRoot(schemaView(this.client), this, true)
    const url = buildV3CollectionUrl(this.client.baseUrl, this)
    return this.client.transportFetch(url, call)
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
  async count(opts?: RequestOptions): Promise<number> {
    const call = callOptions(opts)
    return this._countAt(schemaView(this.client), call, true)
  }

  /**
   * `count()` by the snapshot `at` — with the query's `$select` / `$expand`
   * where `selected`, by its `$filter` alone where not (a checked read's
   * `$count`, #376).
   *
   * @internal
   */
  async _countAt(at: SchemaView, opts: CallOptions, selected: boolean): Promise<number> {
    const q = selected ? this : new V3QueryBuilder<T>(this.entitySet, this.client)
    if (!selected && this.state.filter !== undefined) q.state.filter = this.state.filter
    const { schema } = checkedRoot(at, q, false)
    const select = selected ? wireSelect(at.metadataIndex, schema, q.state.select, q.state.expand) : undefined
    const raw = await this.client.transportGet(buildV3CountUrl(this.client.baseUrl, q, select), opts)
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
   * - A query with `withCount()` is refused (`InvalidArgumentError`,
   *   `argument: 'withCount'`) before any request: by the 1С documentation
   *   `$inlinecount` makes 1С ignore `$skip` / `$top`, and a read by pages
   *   returns no count — take it from `count()`, or read with
   *   `consistency: 'checked'`.
   * - The query is read as it stands at the first `.next()`: changing the
   *   builder while the read goes on does not change the read.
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
    // `signal` / `timeout` / `retry` read by name and checked once, at the first `.next()`, before anything else (#388).
    const callOpts = callOptions(opts)
    // The read's own options, each read once as well: what is checked is what the read goes by.
    const { pageSize: givenSize, consistency, key: givenKey } = opts
    // The default for a size not given alone: `null` is no size either, and refused like any other (#406).
    const pageSize = givenSize === undefined ? 100 : givenSize
    assertPositiveInt(pageSize, `${method}({ pageSize })`)
    if (consistency !== undefined && consistency !== 'checked') {
      throw new InvalidArgumentError(`${method}({ consistency }) takes 'checked' or nothing`, {
        argument: 'consistency',
        received: consistency,
      })
    }
    const key = keyOption(givenKey, consistency, method)
    if (this.state.inlineCount === true) {
      throw new InvalidArgumentError(
        `${method}() reads by $skip / $top, which 1С ignores beside $inlinecount (withCount()) — and returns no count: the number of rows is count(), or a read with consistency: 'checked'`,
        { argument: 'withCount', received: true },
      )
    }
    // The query as it stands at the first `.next()`: a builder changed while the read goes on does not change it.
    const query = new V3QueryBuilder<T>(this.entitySet, this.client)._cloneState(this)
    const st = query.state
    if (st.select !== undefined) st.select = [...st.select]
    if (st.expand !== undefined) st.expand = [...st.expand]
    if (st.orderBy !== undefined) st.orderBy = st.orderBy.map((o) => ({ ...o }))
    const userTop = st.top
    const userSkip = st.skip ?? 0
    // An unchecked read of no rows asks nothing, the schema included; a checked one is refused or not first.
    if (userTop === 0 && consistency === undefined) return
    // One snapshot of the schema for the read: every page is built and read by it, so a refresh landing
    // mid-read neither stops it nor reads its pages two ways — save one a page's reply asked for (a field the
    // schema did not declare, #370): the pages after it are built and read by that one.
    let at = schemaView(this.client)
    const checked = consistency === 'checked' ? consistencyPlan(at, query, key) : undefined
    if (userTop === 0) return
    const tally =
      checked === undefined
        ? undefined
        : new Tally(query.entitySet, await query._countAt(at, callOpts, false), userTop, userSkip)

    let received = 0
    let offset = userSkip
    while (true) {
      const remaining = userTop !== undefined ? userTop - received : undefined
      if (remaining !== undefined && remaining <= 0) break
      const thisPageSize = remaining !== undefined ? Math.min(pageSize, remaining) : pageSize
      // A checked page after the first overlaps the one before by a row — its anchor (#376): the last row read must
      // stand where it stood, or the page boundary moved.
      const anchored = checked !== undefined && tally?.anchored === true
      const skip = anchored ? offset - 1 : offset
      const q = new V3QueryBuilder<T>(query.entitySet, this.client)
        ._cloneState(query)
        .top(anchored ? thisPageSize + 1 : thisPageSize)
        .skip(skip)
      if (checked !== undefined) q.state.orderBy = checked.orderBy
      const read = await q._readAt(at, callOpts, skip)
      if (checked !== undefined && read.at !== at) sameKey(checked, read.at, query, skip)
      at = read.at
      let rows = read.value.value
      // A page of its anchor alone is the end — a page asked without one would read past a boundary no row checks:
      // a server that answers short pages fails a checked read with `reason: 'rows'`, never skips a row unseen.
      if (anchored && checked !== undefined && tally !== undefined) rows = tally.anchor(rows, checked, skip)
      if (rows.length === 0) break
      // Defensive cap: a server that ignores $top must not take the read past `.top()`.
      let page = remaining !== undefined && rows.length > remaining ? rows.slice(0, remaining) : rows
      received += page.length
      offset += page.length
      if (checked !== undefined && tally !== undefined) page = tally.take(page, checked, offset - page.length)
      if (page.length > 0) yield page
    }
    if (tally !== undefined) tally.settle(await query._countAt(at, callOpts, false))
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
  /**
   * The rows asked per request — a positive integer; 100 where it is left out.
   * Anything else, `null` among it, is an `InvalidArgumentError` (#406).
   */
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
   * - drops a row whose key came before on the same page; one of the page
   *   before coming again past the anchor is a moved boundary (`'shift'`);
   * - fails with a {@link ConsistencyError} where the counts differ, or the
   *   rows handed out are not what the window held — `min(top, counted − skip)`
   *   with the query's `.top()` / `.skip()` — after the last page, or as soon as
   *   more rows than that were handed out.
   *
   * - opens every page after the first with the last row read — `$skip` one
   *   less, `$top` one more — and fails with `reason: 'shift'` where that row
   *   is not there: a row removed, written or moved across the cursor since
   *   the page before moved the boundary. The anchor row is dropped; a page
   *   of the anchor alone ends the read (a server answering pages shorter
   *   than asked fails it with `reason: 'rows'`).
   *
   * **The guarantee:** every row that existed through the whole read is
   * handed out exactly once — else a `ConsistencyError` (`reason`: `'shift'`,
   * `'count'`, `'rows'`). Changes past the cursor do not break it; changes
   * before it that cancel out between two pages do not either — save a row
   * crossing the cursor whose move another change before the cursor offsets
   * between the same two pages (a row removed or written, or one crossing the
   * other way: one missed or read twice, the boundary in place), which no
   * offset read tells. A row crosses the cursor only where a field the read is ordered by
   * changes: ordered by the key alone (the default), that is a key changing —
   * a `Ref_Key` never does — so it takes an `orderBy()` by other fields, or a
   * register's record set rewritten with other line keys. Where the full
   * guarantee matters, do not order a checked read by other fields than the
   * key. A schema refreshed mid-read (#370) that gives the rows another key
   * ends the read with an `InvalidArgumentError`; a row without a key field, a
   * `ParseError`.
   *
   * A path whose rows have no key in the schema — a register's virtual table,
   * a path into a tabular part — is an `InvalidArgumentError` before any
   * request; save a register's `Balance` / `Turnovers` / `BalanceAndTurnovers`
   * with its key from `Dimensions=` or {@link PageOptions.key} (#390).
   *
   * **Cost.** Two `$count` requests and a row more per page, and each page ordered by the
   * key: 1С sorts the whole set for every page. Measured on УТ 11.5 (a test
   * base, 2026-12-05): `$count` 0.05–0.11 s; a page of an accumulation
   * register's `_RecordType` (30 000 records) 0.46 s unordered, about 2.3–2.7 s
   * ordered by its key whatever the page's size — on a large set take a large
   * `pageSize`. A register's record sets (`Recorder`, `Recorder_Type`) sorted
   * in 0.18 s.
   */
  consistency?: 'checked'
  /**
   * The key of the rows of a `consistency: 'checked'` read of a register's
   * virtual table, whose rows have none in the schema (#390) — field names of
   * the row, each one its schema declares. Only beside `consistency: 'checked'`
   * (an `InvalidArgumentError` otherwise).
   *
   * - **An accumulation register's `Balance` / `Turnovers` /
   *   `BalanceAndTurnovers` with `Dimensions=`**
   *   (`AccumulationRegister_X/Balance(Dimensions='Номенклатура,Склад')`): a row
   *   aggregates one combination of the dimensions named, so those are its key
   *   — the client takes it from the path itself: each dimension `D` as the
   *   row's field `D_Key` (a reference), `D` with `D_Type` (a composite type),
   *   or `D` (a primitive), by the row's schema; a dimension the row's schema
   *   does not hold is an `InvalidArgumentError`. A `key` given there must name
   *   the same fields (in any order — the order of the `$orderby`).
   * - **Without `Dimensions=`, or on an accounting register** (whose rows
   *   aggregate the account and subconto too, which `Dimensions=` does not
   *   name), the row's dimensions are not told by the EDMX from its resources
   *   and attributes: the key is the caller's to name — every field the rows
   *   are grouped by. Only that each field is in the row's schema is checked,
   *   and the rows are told apart by the whole row, not the key: a key that
   *   leaves a dimension out never makes two rows pass for one. Where the set
   *   changes meanwhile, such a key — not a total order — fails the read with
   *   a `ConsistencyError` rather than lose a row unseen — and so does a
   *   resource of the row a page opens with changing between two pages (the
   *   whole row is its identity), the set unchanged otherwise: read again.
   *   Every row handed out is remembered then, by a 128-bit digest: the
   *   read's memory grows with the rows it reads (some tens of bytes a row) —
   *   with an accumulation register's `Dimensions=` it does not.
   * - A `select()` on a virtual table changes what 1С groups the rows by;
   *   the counts are taken without it — a narrower `select()` fails the read
   *   with `reason: 'rows'`.
   * - 1С takes no `Periodicity` (501, checked live on УТ 11.5): `Turnovers`
   *   rows carry no period, which so never is part of the key.
   *
   * On a path whose rows have a key in the schema (an entity set) a `key`
   * given must name that key's fields. Other virtual tables are refused with
   * or without one, as before.
   */
  key?: readonly string[]
}

/** The virtual tables whose rows a `Dimensions=` argument aggregates — the ones whose key it gives (#390). */
const DIMENSIONED = new Set(['Balance', 'Turnovers', 'BalanceAndTurnovers'])

/**
 * `PageOptions.key` read and checked — an array of non-empty strings, given
 * only beside `consistency: 'checked'` — copied; `undefined` where none.
 */
function keyOption(given: unknown, consistency: unknown, method: string): readonly string[] | undefined {
  if (given === undefined) return undefined
  if (consistency !== 'checked') {
    throw new InvalidArgumentError(`${method}({ key }) goes only with consistency: 'checked'`, {
      argument: 'key',
      received: given,
    })
  }
  // Every index read, up to the first that is no name — a hole included (`every` / `map` skip one).
  const items: string[] = []
  if (Array.isArray(given)) {
    for (let i = 0; i < given.length; i++) {
      const k: unknown = Object.hasOwn(given, i) ? given[i] : undefined
      if (typeof k !== 'string' || k.trim() === '') break
      items.push(k)
    }
  }
  if (!Array.isArray(given) || items.length === 0 || items.length !== given.length) {
    throw new InvalidArgumentError(`${method}({ key }) must be a non-empty array of the rows' field names`, {
      argument: 'key',
      received: given,
    })
  }
  const key = items.map((k) => k.trim())
  if (new Set(key).size !== key.length) {
    throw new InvalidArgumentError(`${method}({ key }) names a field twice`, { argument: 'key', received: given })
  }
  return key
}

/** How a checked read goes: the key of its rows, how they are told apart, and the `$orderby` it sends. */
interface ConsistencyPlan extends RowIdentity {
  key: readonly string[]
  /** The `key` the caller gave — the plan of a page a refresh read is made again with it. */
  given: readonly string[] | undefined
  /** The key fields' Edm types — a refresh that changes one changes how a key reads. */
  types: readonly string[]
  orderBy: { field: string; dir: 'asc' | 'desc' }[]
}

/**
 * The plan of a `consistency: 'checked'` read of `q` by the snapshot `at` —
 * refused before any request where its rows have no key, its `orderBy()`
 * leaves a key field out, or its `select()` does.
 */
function consistencyPlan(
  at: SchemaView,
  q: V3QueryBuilder<unknown>,
  given: readonly string[] | undefined,
): ConsistencyPlan {
  const { schema } = checkedRoot(at, q, true)
  const { key, identity } = rowKey(at.metadataIndex, q.entitySet, schema, given)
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
    .flatMap((n) => (typeof n === 'string' ? n.split(',') : []))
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
    identity,
    given,
    types: keyTypes(schema, key),
    orderBy: own.length > 0 ? own.map((o) => ({ ...o })) : key.map((field) => ({ field, dir: 'asc' as const })),
  }
}

/**
 * The key a checked read of `path` goes by (#390): the schema's (`EntitySchema.key`) — a `given` one naming the
 * same fields; for a `Balance` / `Turnovers` / `BalanceAndTurnovers` with `Dimensions=`, the row's fields of the
 * dimensions named — a `given` one naming the same; for one without, the `given` one, each field the row's schema
 * declares. Anything else is an `InvalidArgumentError` saying what would make it.
 */
function rowKey(
  index: MetadataIndex,
  path: string,
  schema: EntitySchema,
  given: readonly string[] | undefined,
): { key: readonly string[]; identity: 'key' | 'row' } {
  const own = schema.key
  if (own !== undefined && own.length > 0) {
    return { key: sameFields(own, given, `the key of ${JSON.stringify(path)}`), identity: 'key' }
  }
  // The path taken apart as the schema of its rows was found by it (`typeNameOfPath`, #407).
  const parts = readPathParts(index, path)
  if (parts.kind !== 'call' || !DIMENSIONED.has(parts.fn)) {
    throw new InvalidArgumentError(
      `consistency 'checked' needs the key of the rows, and those of ${JSON.stringify(path)} have none in the schema (a tabular part's, a virtual table without dimensions) — read it unchecked, or read the register's records set (<Reg>_RecordType)`,
      { argument: 'consistency', received: path },
    )
  }
  const { set, fn, args } = parts
  const named = Object.keys(args).find((n) => n.toLowerCase() === 'dimensions')
  const dimensions = named !== undefined ? args[named] : undefined
  // An accumulation register's rows aggregate the dimensions named alone; an accounting register's also its account
  // and subconto, which `Dimensions=` does not name — its key is the caller's.
  if (dimensions !== undefined && set.startsWith('AccumulationRegister_')) {
    const derived = dimensionFields(path, schema, dimensions)
    return { key: sameFields(derived, given, `the dimensions of ${JSON.stringify(path)}`), identity: 'key' }
  }
  if (given === undefined) {
    throw new InvalidArgumentError(
      set.startsWith('AccumulationRegister_')
        ? `consistency 'checked' needs the key of the rows of ${JSON.stringify(path)}: name the dimensions in the path (${fn}(Dimensions='…')) — they are the rows' key — or give key: [the row's dimension fields]`
        : `consistency 'checked' needs the key of the rows of ${JSON.stringify(path)}: give key: [the row's dimension fields — its account and subconto among them]`,
      { argument: 'key', received: path },
    )
  }
  const unknown = given.filter((k) => !Object.hasOwn(schema.properties, k))
  if (unknown.length > 0) {
    throw new InvalidArgumentError(
      `key of the checked read of ${JSON.stringify(path)}: ${unknown.join(', ')} ${unknown.length > 1 ? 'are no fields' : 'is no field'} of its rows in the schema`,
      { argument: 'key', received: given },
    )
  }
  return { key: given, identity: 'row' }
}

/**
 * The row's fields of the dimensions a `Dimensions=` argument names, in its order, each once — `D_Key` for a
 * reference (an `Edm.Guid`), `D` and `D_Type` for a composite type, `D` for a primitive, by the row's schema; a
 * dimension it holds none of is an `InvalidArgumentError`.
 */
function dimensionFields(path: string, schema: EntitySchema, dimensions: string): string[] {
  const names = [
    ...new Set(
      dimensions
        .split(',')
        .map((d) => d.trim())
        .filter((d) => d !== ''),
    ),
  ]
  if (names.length === 0) {
    throw new InvalidArgumentError(`The Dimensions of ${JSON.stringify(path)} name none: no key to read it by`, {
      argument: 'consistency',
      received: path,
    })
  }
  const has = (n: string): boolean => Object.hasOwn(schema.properties, n)
  return names.flatMap((d) => {
    if (has(`${d}_Key`) && schema.properties[`${d}_Key`]?.type === 'Edm.Guid') return [`${d}_Key`]
    if (isCompositeReference(schema, d)) return [d, `${d}_Type`]
    if (has(d)) return [d]
    throw new InvalidArgumentError(
      `The dimension ${JSON.stringify(d)} named in the Dimensions of ${JSON.stringify(path)} is no field of its rows in the schema (neither ${d}_Key nor ${d})`,
      { argument: 'consistency', received: path },
    )
  })
}

/** `key`, or `given` where it names the same fields — its order then — else an `InvalidArgumentError`. */
function sameFields(key: readonly string[], given: readonly string[] | undefined, what: string): readonly string[] {
  if (given === undefined) return key
  if (given.length === key.length && given.every((k) => key.includes(k))) return given
  throw new InvalidArgumentError(`key ${given.join(', ')} is not ${what} — ${key.join(', ')}`, {
    argument: 'key',
    received: given,
  })
}

/** The Edm type of each key field — `''` for one the schema does not hold. */
function keyTypes(schema: EntitySchema, key: readonly string[]): string[] {
  return key.map((k) => (Object.hasOwn(schema.properties, k) ? (schema.properties[k]?.type ?? '') : ''))
}

/**
 * A checked read whose page a refresh read by another schema (#370) goes on only where that schema gives its rows
 * the same key: the read is ordered and deduplicated by the key it started with.
 */
function sameKey(plan: ConsistencyPlan, at: SchemaView, q: V3QueryBuilder<unknown>, skip: number): void {
  const schema = requirePathSchema(at.metadataIndex, q.entitySet, at.loadedAt).schema
  let rows: { key: readonly string[]; identity: 'key' | 'row' }
  try {
    rows = rowKey(at.metadataIndex, q.entitySet, schema, plan.given)
  } catch (e) {
    if (!(e instanceof InvalidArgumentError)) throw e
    throw new InvalidArgumentError(
      `The schema refreshed during the checked read of ${JSON.stringify(q.entitySet)} (page at $skip ${skip}) gives its rows no key it was read by: ${e.message} — read again`,
      { argument: 'consistency', received: q.entitySet, cause: e },
    )
  }
  const { key, identity } = rows
  const types = keyTypes(schema, key)
  if (
    identity === plan.identity &&
    key.length === plan.key.length &&
    key.every((k, i) => k === plan.key[i] && types[i] === plan.types[i])
  )
    return
  throw new InvalidArgumentError(
    `The schema refreshed during the checked read of ${JSON.stringify(q.entitySet)} (page at $skip ${skip}) gives its rows another key — ${key.map((k, i) => `${k} ${types[i]}`).join(', ') || 'none'} for ${plan.key.map((k, i) => `${k} ${plan.types[i]}`).join(', ')}: the read was ordered and deduplicated by the old one — read again`,
    { argument: 'consistency', received: q.entitySet },
  )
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
  /**
   * Every row handed out, by its identity — kept only where rows are told apart whole (a caller's key, #390): an
   * order by such a key is not total, so a row may come again from any page before, not the last one only.
   */
  #handed: Set<string> | undefined
  /** The key of the last row read — the anchor the next page must open with; none before the first page. */
  #last: string | undefined

  constructor(entitySet: string, counted: number, top: number | undefined, skip: number) {
    this.#entitySet = entitySet
    this.#counted = counted
    this.#expected = Math.min(top ?? Number.POSITIVE_INFINITY, Math.max(0, counted - skip))
  }

  /** Whether a page was read: the next one opens with its last row, the anchor. */
  get anchored(): boolean {
    return this.#last !== undefined
  }

  /**
   * The rows of a page read from `skip` — one before the cursor — without its anchor: the first row must be the
   * last row read, by its key, or the page boundary moved — a row removed, written or moved across the cursor
   * since the page before (a `ConsistencyError`, `reason: 'shift'`).
   */
  anchor<R>(rows: R[], plan: RowIdentity, skip: number): R[] {
    const first = rows.length > 0 ? identityOf(rows[0], plan, this.#entitySet, skip) : undefined
    if (first !== this.#last) throw this.#error('shift', undefined, skip)
    return rows.slice(1)
  }

  /**
   * `page` — its rows from `offset` — without a row whose key came before on it; a row of the page before past a
   * matched anchor, or the rows past the window — a `ConsistencyError`.
   */
  take<R>(page: R[], plan: RowIdentity, offset: number): R[] {
    const keys = new Set<string>()
    const kept: R[] = []
    let last: string | undefined
    for (const [i, row] of page.entries()) {
      const k = identityOf(row, plan, this.#entitySet, offset + i)
      last = k
      // Past a matched anchor no row of the page before comes again where the set stood still: one that does is a
      // boundary that moved — or a server that ignores `$skip`, which would otherwise read on forever.
      if (this.#last !== undefined && this.#before.has(k)) throw this.#error('shift', undefined, offset + i)
      if (plan.identity === 'row') {
        this.#handed ??= new Set()
        // A row handed out on any page before, come again: rows of an incomplete key reordered between requests —
        // another row may have been passed over for it.
        if (!keys.has(k) && this.#handed.has(k)) throw this.#error('shift', undefined, offset + i)
      }
      const seen = keys.has(k)
      keys.add(k)
      if (seen) {
        this.#duplicates++
        continue
      }
      kept.push(row)
    }
    this.#before = keys
    if (this.#handed !== undefined) for (const k of keys) this.#handed.add(k)
    if (last !== undefined) this.#last = last
    this.#distinct += kept.length
    if (this.#distinct > this.#expected) throw this.#error('rows', undefined)
    return kept
  }

  /** The check after the last page, by the `$count` taken then. */
  settle(countedAfter: number): void {
    if (countedAfter !== this.#counted) throw this.#error('count', countedAfter)
    if (this.#distinct !== this.#expected) throw this.#error('rows', countedAfter)
  }

  #error(reason: ConsistencyReason, countedAfter: number | undefined, skip?: number): ConsistencyError {
    const why =
      reason === 'shift'
        ? `the page at $skip ${skip} did not open with the last row read — the page boundary moved`
        : reason === 'count'
          ? `$count before ${this.#counted}, after ${countedAfter}`
          : `${this.#distinct} distinct rows read, ${this.#expected} expected (${this.#duplicates} duplicates dropped)${countedAfter === undefined ? ' — the read stopped early' : ''}`
    return new ConsistencyError(
      `The read of ${JSON.stringify(this.#entitySet)} is not consistent — the set changed while it was read: ${why}. The rows handed out stand as read: read again, or refuse them`,
      {
        entitySet: this.#entitySet,
        reason,
        counted: this.#counted,
        countedAfter,
        distinct: this.#distinct,
        duplicates: this.#duplicates,
        expected: this.#expected,
      },
    )
  }
}

/**
 * A row's key as one text — its key fields' values in order, each as its JSON (a `bigint`, a `OneCDateTime` by its
 * text; the empty date, read as `null`, as `null`). A row without a key field is a reply no checked read can stand
 * on — a `ParseError`.
 */
/**
 * How a checked read tells its rows apart: by the key — the schema's, or a virtual table's from its `Dimensions=`,
 * whole by construction — or, under a key the caller named (#390), by the whole row: such a key may leave a dimension
 * out, and two rows sharing it must never pass for one — not dropped as a duplicate, not taken for the anchor — so a
 * row is lost loudly, never unseen. Its key fields must still be there.
 */
interface RowIdentity {
  readonly key: readonly string[]
  readonly identity: 'key' | 'row'
}

/** A row's identity under `plan` — its key ({@link keyOfRow}), or, by `'row'`, every field of it as one text. */
function identityOf(row: unknown, plan: RowIdentity, entitySet: string, at: number): string {
  const key = keyOfRow(row, plan.key, entitySet, at)
  if (plan.identity === 'key') return key
  const r = row as Record<string, unknown>
  try {
    // Every field as JSON writes it — a nested value whole, a `OneCDateTime` by its `toJSON`, a `bigint` as its text —
    // kept as 128 bits of its SHA-256: every row handed out is remembered, at a fixed size whatever the row's.
    const text = JSON.stringify(
      Object.keys(r)
        .sort()
        .map((k) => [k, r[k]]),
      canonical,
    )
    return createHash('sha256').update(text).digest('base64url').slice(0, 22)
  } catch (cause) {
    throw new ParseError(
      `The row at $skip ${at} of the checked read of ${JSON.stringify(entitySet)} does not serialize: no row is told apart by it`,
      { cause },
    )
  }
}

/**
 * `JSON.stringify`'s replacer for a row's identity: a `bigint` as its text, a nested object with its keys in order —
 * an unchanged value sent with its fields in another order is the same row. Arrays keep their order; a value's own
 * `toJSON` has run before.
 */
function canonical(_k: string, v: unknown): unknown {
  if (typeof v === 'bigint') return String(v)
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(v).sort()) setOwn(out, k, (v as Record<string, unknown>)[k])
  return out
}

/** A value as one key text takes it: a `bigint` or an object (a `OneCDateTime`) by its text. */
function plainValue(v: unknown): unknown {
  return typeof v === 'bigint' || (typeof v === 'object' && v !== null) ? String(v) : v
}

function keyOfRow(row: unknown, key: readonly string[], entitySet: string, at: number): string {
  const r = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>
  return JSON.stringify(
    key.map((k) => {
      const v = Object.hasOwn(r, k) ? r[k] : undefined
      if (v === undefined) {
        throw new ParseError(
          `The row at $skip ${at} of the checked read of ${JSON.stringify(entitySet)} has no key field ${k}: no duplicate is told by it`,
        )
      }
      return plainValue(v)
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
