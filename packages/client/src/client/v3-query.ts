import { parseOptsFor, parseV3Collection, parseV3Count } from '../parser.js'
import { assertPositiveInt, QueryBuilder } from '../query/builder.js'
import { readFormat, wireSelect } from '../read-format.js'
import { schemaOfPath, typeNameOfPath } from '../schema-lookup.js'
import { buildV3CollectionUrl, buildV3CountUrl } from '../url-builder.js'
import type { EntitySchema, MetadataIndex } from '../validate.js'
import type { RequestOptions } from './options.js'
import type { ODataV3Client } from './v3-client.js'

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
   * #300) — `undefined` without an index or for a path it does not record.
   * Own keys only: an inherited name (`constructor`) is no set and no schema.
   *
   * @internal
   */
  protected override filterSchema(): { metadataIndex: MetadataIndex; entity: EntitySchema } | undefined {
    const metadataIndex = this.client.metadataIndex
    const entity = schemaOfPath(metadataIndex, this.entitySet)
    return metadataIndex !== undefined && entity !== undefined ? { metadataIndex, entity } : undefined
  }

  /** Execute the query and return parsed `{ value, count?, odataMetadata }`. */
  async get(opts: RequestOptions = {}): Promise<{ odataMetadata: string; value: T[]; count?: number }> {
    const { select, format } = queryWire(this.client, this)
    const url = buildV3CollectionUrl(this.client.baseUrl, this, format, select)
    const raw = await this.client.transportGet(url, opts, format)
    // The `$expand` goes with the rows: where a row leaves a composite reference's `_Type` out, the type its
    // expanded entity has is the one the `$expand` names (#302).
    const expand = this.state.expand
    const parse = parseOptsFor(this.client, this.entitySet)
    return parseV3Collection<T>(
      raw.body,
      expand !== undefined && expand.length > 0 ? { ...parse, expand, expandAt: '' } : parse,
    )
  }

  /** Escape hatch — return native `Response` without parsing. */
  async raw(opts: RequestOptions = {}): Promise<Response> {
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
    const index = this.client.metadataIndex
    const url = buildV3CountUrl(
      this.client.baseUrl,
      this,
      wireSelect(index, typeNameOfPath(index, this.entitySet), this.state.select),
    )
    const raw = await this.client.transportGet(url, opts)
    return parseV3Count(raw.body)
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

    while (true) {
      const remaining = userTop !== undefined ? userTop - yielded : undefined
      if (remaining !== undefined && remaining <= 0) return

      const thisPageSize = remaining !== undefined ? Math.min(pageSize, remaining) : pageSize

      const page = await new V3QueryBuilder<T>(this.entitySet, this.client)
        ._cloneState(this)
        .top(thisPageSize)
        .skip(offset)
        .get({
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
          ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
        })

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
  client: ODataV3Client<unknown>,
  q: V3QueryBuilder<unknown>,
): { select: readonly string[] | undefined; format: string } {
  const index = client.metadataIndex
  const typeName = typeNameOfPath(index, q.entitySet)
  const select = wireSelect(index, typeName, q.state.select)
  return { select, format: readFormat(index, typeName, { select: select ?? q.state.select, expand: q.state.expand }) }
}
