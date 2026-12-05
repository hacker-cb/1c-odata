import { InvalidArgumentError } from '../errors.js'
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
   * Async iterator paginating through the collection.
   *
   * Honours user-supplied `.top(N)` and `.skip(K)` from the builder state:
   * `.top(N)` caps the total number of yielded items, `.skip(K)` is the starting
   * offset. `pageSize` is the per-request transport detail and is independent.
   *
   * - `.top(N)` with N < pageSize: single request with `$top=N`.
   * - `.top(N)` not multiple of pageSize: last request shrinks to the remaining count.
   * - `.skip(K)`: first request issues `$skip=K`, subsequent requests advance from there.
   * - No `.top()` set: continues until server returns a short or empty page.
   *
   * Per-page timeout via `opts.timeout`; total budget via `opts.signal`.
   *
   * Every page is built and read by the schema the client held at the first
   * `.next()`: a refresh landing mid-stream reaches the next stream, not this one
   * — save one a page's own reply asked for (a field the schema did not
   * declare, read again by the refreshed schema, #370): the pages after it are
   * built and read by that one. A page whose reply the refresh did not settle
   * ends the stream with a `SchemaMismatchError` carrying the page's `offset`
   * (its `$skip`); the pages before it were handed out.
   *
   * @throws {InvalidArgumentError} on first `.next()` if `opts.pageSize` is not a positive integer.
   */
  async *stream(opts: RequestOptions & { pageSize?: number } = {}): AsyncGenerator<T> {
    const pageSize = opts.pageSize ?? 100
    assertPositiveInt(pageSize, 'stream({ pageSize })')

    const userTop = this.state.top
    const userSkip = this.state.skip ?? 0

    if (userTop === 0) return

    let yielded = 0
    let offset = userSkip
    // One snapshot of the schema for the stream: every page is built and read by it, so a refresh landing
    // mid-stream neither stops it nor reads its pages two ways — save one a page's reply asked for (a field the
    // schema did not declare, #370): the pages after it are built and read by that one.
    let at = schemaView(this.client)

    while (true) {
      const remaining = userTop !== undefined ? userTop - yielded : undefined
      if (remaining !== undefined && remaining <= 0) return

      const thisPageSize = remaining !== undefined ? Math.min(pageSize, remaining) : pageSize

      const read = await new V3QueryBuilder<T>(this.entitySet, this.client)
        ._cloneState(this)
        .top(thisPageSize)
        .skip(offset)
        ._readAt(
          at,
          {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
            ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
            ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
          },
          offset,
        )
      const page = read.value
      at = read.at

      if (page.value.length === 0) return
      for (const item of page.value) {
        // Defensive cap: a server that ignores $top must not let us exceed userTop.
        if (userTop !== undefined && yielded >= userTop) return
        yield item
        yielded++
      }
      if (page.value.length < thisPageSize) return
      offset += page.value.length
    }
  }

  /** @internal */
  _cloneState(other: V3QueryBuilder<T>): this {
    Object.assign(this.state, other.state)
    return this
  }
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
