import type {
  BalanceArgs,
  DrCrTurnoversArgs,
  ReadFiCountOptions,
  ReadFiOptions,
  ReadFiPage,
  RecordsWithExtDimensionsArgs,
  RegisterHelper,
  SliceArgs,
  TurnoversArgs,
  UntypedEntity,
  V3QueryBuilder,
} from '@1c-odata/client'
import { formatInZone, InvalidArgumentError, parseInZone } from '@1c-odata/client'
import { raw } from '@1c-odata/client/filter'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { ReadPool } from '../connection-pool.js'
import { clampTop, type Limits } from '../limits.js'
import { capLongStrings, type FitResult, fitRows, stripNoise, toJsonSafe } from '../rows.js'
import { toolResult } from './_result.js'

/** A Ref_Key GUID — checked in the schema so a malformed key fails before any connection is opened. */
// Both cases spelled out: the JSON Schema an MCP client receives keeps `.source`, not the `i` flag.
/**
 * How an `Edm.Int64` reads and how it is filtered (#316): the server reads it
 * as its decimal string by default, while 1С compares it only as a bare
 * number — a quoted one matches nothing, silently.
 */
const INT64_FILTER_HINT =
  'An Edm.Int64 field (e.g. LineNumber) reads as a decimal string ("LineNumber": "1") unless the connection sets int64Mode; in a filter or condition it is a number, unquoted ("LineNumber eq 1") — quoted, 1С matches nothing.'

const GUID_SHAPE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/** Register virtual tables, keyed by RegisterHelper method name. */
const REGISTER_TABLES = [
  'balance',
  'turnovers',
  'balanceAndTurnovers',
  'sliceFirst',
  'sliceLast',
  'drCrTurnovers',
  'extDimensions',
  'recordsWithExtDimensions',
] as const

interface RegisterQueryArgs {
  table: (typeof REGISTER_TABLES)[number]
  // `| undefined` mirrors the zod-inferred argument shape (optional + undefined)
  // under exactOptionalPropertyTypes.
  period?: string | undefined
  periodFrom?: string | undefined
  periodTo?: string | undefined
  condition?: string | undefined
  dimensions?: string | undefined
  accountCondition?: string | undefined
  balancedAccountCondition?: string | undefined
  extraDimensions?: string | undefined
  balancedExtraDimensions?: string | undefined
}

interface QueryOptions {
  filter?: string | undefined
  select?: string[] | undefined
  expand?: string[] | undefined
  orderBy?: { field: string; dir?: 'asc' | 'desc' | undefined }[] | undefined
}

/** Apply the non-paging query options ($filter/$select/$expand/$orderby) to a builder. */
function applyQueryOptions(builder: V3QueryBuilder<UntypedEntity>, opts: QueryOptions): V3QueryBuilder<UntypedEntity> {
  let q = builder
  const filter = opts.filter
  if (filter !== undefined && filter.trim() !== '') q = q.filter(() => raw(filter))
  if (opts.select !== undefined && opts.select.length > 0) q = q.select(...opts.select)
  if (opts.expand !== undefined && opts.expand.length > 0) q = q.expand(...opts.expand)
  if (opts.orderBy !== undefined) for (const o of opts.orderBy) q = q.orderBy(o.field, o.dir ?? 'asc')
  return q
}

/**
 * One page of `q` and, with `count`, the total from the set's `/$count` (the
 * same `$filter`, `$select` and `$expand`, #215 — on a virtual table in the
 * path 1С counts the rows rolled up by the `$select`, which may be fewer than
 * it returns) in parallel — never `$inlinecount`, with which 1С by its 8.3.27
 * documentation drops `$skip` / `$top` (#206). One failing aborts the other
 * rather than leave it loading what no one reads; `signal` — the MCP request's
 * own — aborts both.
 */
async function pageAndCount(
  q: V3QueryBuilder<UntypedEntity>,
  count: boolean,
  signal: AbortSignal,
): Promise<{ value: UntypedEntity[]; count?: number }> {
  if (!count) return { value: (await q.get({ signal })).value }
  const sibling = new AbortController()
  const both = AbortSignal.any([signal, sibling.signal])
  try {
    const [page, total] = await Promise.all([q.get({ signal: both }), q.count({ signal: both })])
    return { value: page.value, count: total }
  } catch (err) {
    sibling.abort()
    throw err
  }
}

/** A page as `query` and `register_query` return it: its rows, whether 1С has more past them, and a summary note. */
interface Page<T> {
  value: T[]
  /** Whether rows remain past this page — the byte budget aside. */
  more: boolean
  /**
   * Why the page cannot be placed at its `skip` (#235) — and then paging on by
   * `skip` does not reach the rows left. Absent on a page that can be placed.
   */
  ambiguous?: Ambiguity
  note: string
}

/**
 * Why a page cannot be placed at its `skip`, as `pagination.ambiguous` reports
 * it: `skipIgnoredOrCountShort` — at a `skip`, 1С sent as many rows as it
 * counted (or, ignoring `$top`, more): it ignored `$skip` (these are the set's
 * first rows) or counts fewer rows than it has; `skipUnverified` — 1С ignored
 * `$top` and no count was asked for, so whether it kept to `$skip` is unknown.
 */
type Ambiguity = 'skipIgnoredOrCountShort' | 'skipUnverified'

/** The `pagination.ambiguous` field as a tool's description tells it — `register_query` always counts, so never answers `skipUnverified`. */
function ambiguousDoc(tool: 'query' | 'register_query'): string {
  const unverified =
    tool === 'query'
      ? '; "skipUnverified" — at a skip 1С ignored $top and no count was asked for, so whether it kept to $skip is unknown (page with count:true)'
      : ''
  return `pagination.ambiguous is present only on a page 1С's answer leaves unplaced (then hasMore is false): "skipIgnoredOrCountShort" — at a skip 1С sent as many rows as it counted (or, ignoring $top, more), so it either ignored $skip (these are the first rows) or counts fewer rows than it has${unverified}. Do not page on or join such a page to the previous ones — narrow the request instead.`
}

/**
 * The page `query` and `register_query` return from the `rows` 1С sent for
 * `limit` at `offset`, never more than `limit` rows, and never rows dropped on
 * a guess (#209, #214). A page past `limit` (a publication ignoring `$top`) is
 * cut back to `limit` from its start. Where `skip` is set and 1С sent exactly
 * as many rows as it counted — or, ignoring `$top`, more — the page is
 * ambiguous: 1С either ignored `$skip` (these are the set's first rows) or
 * counted fewer rows than it has (a `$select` rolling a register virtual table
 * up). So is a page past `limit` at a `skip` without a count. Such a page offers no paging
 * on, and the note says why and how to `narrow` instead. Within `limit`, a
 * full page goes on whatever the count says (see {@link moreAfter}).
 */
function placePage<T>(rows: T[], limit: number, offset: number, total: number | undefined, narrow: string): Page<T> {
  const topIgnored = rows.length > limit
  // An empty page is never ambiguous; a non-empty one past a count of 0 is (the count missed them).
  const counted = offset > 0 && total !== undefined && rows.length > 0
  const ambiguous = counted && (rows.length === total || (topIgnored && rows.length > total))
  if (!ambiguous && !topIgnored) {
    return { value: rows, more: moreAfter(offset, rows.length, limit, total), note: '' }
  }
  const value = rows.slice(0, limit)
  const cut = topIgnored ? `; the page was cut to ${limit} of them` : ''
  if (ambiguous) {
    const as = rows.length === total ? 'exactly as many as' : 'more than'
    const note = ` ⚠ 1С returned ${rows.length} rows at skip ${offset} — ${as} it counted: it either ignored $skip (these are the set's first rows) or counts fewer rows than it has (a $select rolling a register virtual table up)${cut}, taken as starting at skip. Paging on stops here: ${narrow}.`
    return { value, more: false, ambiguous: 'skipIgnoredOrCountShort', note }
  }
  const sent = ` ⚠ 1С returned ${rows.length} rows for top ${limit} — it ignored $top here${cut}, taken as starting at skip.`
  // At skip 0 no $skip was sent: the rows start at 0 whatever 1С did with it.
  if (total === undefined && offset > 0) {
    return {
      value,
      more: false,
      ambiguous: 'skipUnverified',
      note: `${sent} Whether 1С honoured $skip is unknown: page with count:true.`,
    }
  }
  // Every row from where 1С started is in hand: what is left of them says whether more remain.
  return { value, more: value.length < rows.length, note: sent }
}

/**
 * Whether rows remain past a page of `fetched` rows at `offset`, 1С having
 * kept to `$skip` / `$top`. An empty page ends the paging, and a full page
 * goes on whatever the `total` says: on a register virtual table 1С may count
 * the rows rolled up by a `$select` and return them un-rolled — a `total`
 * below the rows, which a full page may land on exactly (#215, #234). The
 * price is one empty page where the rows really end on a page boundary. A
 * short page ends the paging unless the `total` says rows remain.
 */
function moreAfter(offset: number, fetched: number, limit: number, total: number | undefined): boolean {
  if (fetched === 0) return false
  if (fetched === limit) return true
  return total !== undefined && offset + fetched < total
}

/**
 * Shape rows for return: optionally strip annotation noise (`compact`), cap any
 * oversized string field so a single fat row (e.g. a base64 ValueStorage) can't
 * blow the budget, then truncate the array to the byte budget.
 */
function shapeRows<T>(rows: T[], compact: boolean | undefined, limits: Limits): FitResult<T> {
  const cleaned = compact === true ? rows.map((r) => stripNoise(r)) : rows
  const capped = cleaned.map((r) => capLongStrings(r, limits.maxBytes)) as T[]
  return fitRows(capped, limits.maxBytes)
}

/** A `… of N fetched rows; narrow with …` note for the summary, or '' when nothing was dropped. */
function truncationNote(truncated: boolean, shown: number, fetched: number, limits: Limits, narrow: string): string {
  if (!truncated) return ''
  return ` ⚠ Output truncated to ${shown} of ${fetched} fetched rows (~${limits.maxBytes}-byte budget); ${narrow}.`
}

/** Entity-set paths that are really register virtual tables / flat record sets — nudge toward register_query. */
const REGISTER_VT =
  /\/(Balance|Turnovers|BalanceAndTurnovers|SliceFirst|SliceLast|DrCrTurnovers|ExtDimensions|RecordsWithExtDimensions)\b/

/** A virtual table with its parameters in the path — `…/Turnovers(StartPeriod=…)` — one segment for all of them. */
const PARAMS_IN_PATH = /\/\w+\([^)]*=/

function registerHint(entitySet: string): string {
  if (REGISTER_VT.test(entitySet)) {
    const segment = PARAMS_IN_PATH.test(entitySet)
      ? ' Here its parameters share one URL path segment, which IIS caps at 260 characters by default (about two GUIDs in a condition); register_query sends them in the query string.'
      : ''
    return ` Tip: this is a register virtual table — register_query aggregates it server-side.${segment}`
  }
  if (entitySet.endsWith('_RecordType'))
    return ' Tip: for totals/balances prefer register_query (server-side aggregation by dimensions) over raw _RecordType rows.'
  return ''
}

/**
 * Register the read-only data tools (queries, lookups, register virtual tables).
 * Each hands its MCP request's `signal` to every request it makes to 1С, so a
 * request the MCP client cancels (`notifications/cancelled`) aborts them rather
 * than wait out a reply no one reads (#216). Resolving the
 * connection (`pool.get`) is left out: its `$metadata` download is shared by
 * every call waiting on the same connection, which one caller's cancel must
 * not fail.
 */
export function registerDataTools(server: McpServer, pool: ReadPool, limits: Limits): void {
  server.registerTool(
    'query',
    {
      title: 'Query data',
      description:
        'Read-only OData query against an entity set ($filter, $select, $expand, $orderby, $top/$skip, optional count). Large results are truncated to a byte budget — use select to keep them small. With expand, also include the navigation property in select (e.g. "Партнер/Description") or the expanded data is dropped. To look up records by key use get_entity (once per id) — do NOT build long "Ref_Key eq … or …" filters; 1С rejects over-long URLs with HTTP 404 (keep any OR-batch ≤ ~10). For register balances/turnovers/totals use register_query, not raw "*_RecordType" rows. Do not pass a register virtual table with its parameters in the path as entitySet ("AccountingRegister_X/Turnovers(StartPeriod=…,AccountCondition=\'…\')"): they all share ONE URL path segment, which IIS caps at 260 characters by default — about two GUIDs in a condition — and rejects with HTTP 400 "Invalid URL"; register_query sends them in the query string, with no such limit. ' +
        ambiguousDoc('query'),
      inputSchema: {
        connection: z.string().describe('Connection name'),
        entitySet: z.string().describe('Entity set, e.g. Catalog_Валюты'),
        filter: z.string().optional().describe(`Raw OData $filter, e.g. "DeletionMark eq false". ${INT64_FILTER_HINT}`),
        select: z
          .array(z.string())
          .optional()
          .describe(
            'Properties to return ("*" = all, "**" = all minus tabular parts). With expand, include the nav prop or "Nav/Field" too.',
          ),
        expand: z.array(z.string()).optional().describe('Navigation properties to expand'),
        orderBy: z
          .array(z.object({ field: z.string(), dir: z.enum(['asc', 'desc']).optional() }))
          .optional()
          .describe('Sort specification (applied in order)'),
        top: z.number().int().optional().describe('Max rows to return this page (server-capped; omit for the default)'),
        skip: z.number().int().min(0).optional().describe('Offset for pagination (default 0)'),
        count: z
          .boolean()
          .optional()
          .describe(
            'Include the total row count — a parallel /$count request with the same filter, select and expand. On a register virtual table in the path with select, 1С counts the rows rolled up by it, and on some bases (production УТ) returns them un-rolled: then the count is below the number of rows — page on while hasMore holds, until a page comes back short or empty, rather than by the count.',
          ),
        compact: z
          .boolean()
          .optional()
          .describe(
            'Drop 1С "*_Type" annotation companions and @odata noise to save space. Caveat: also removes composite-type discriminators like Value_Type/Ref_Type, so omit it when you need to know which entity a "*_Key" points to.',
          ),
      },
    },
    async ({ connection, entitySet, filter, select, expand, orderBy, top, skip, count, compact }, { signal }) =>
      toolResult(async () => {
        const { client } = await pool.get(connection)
        const limit = clampTop(top, limits)
        const offset = skip ?? 0
        let q = applyQueryOptions(client.query<UntypedEntity>(entitySet), { filter, select, expand, orderBy }).top(
          limit,
        )
        if (offset > 0) q = q.skip(offset)

        const page = await pageAndCount(q, count === true, signal)
        const total = page.count
        const {
          value,
          more,
          ambiguous,
          note: topNote,
        } = placePage(page.value, limit, offset, total, 'narrow with filter, or use register_query for a register')
        const pageable = ambiguous === undefined
        const fetched = value.length
        const { rows, truncated } = shapeRows(value, compact, limits)
        const note = truncationNote(
          truncated,
          rows.length,
          fetched,
          limits,
          `narrow with select${pageable ? ', set compact:true, or page with skip' : ' or set compact:true'}`,
        )
        return {
          summary: `${rows.length} row(s)${total !== undefined ? ` of ${total} total` : ''} from ${entitySet}.${note}${topNote}${registerHint(entitySet)}`,
          data: {
            connection,
            entitySet,
            ...(total !== undefined ? { count: total } : {}),
            pagination: {
              skip: offset,
              top: limit,
              fetched,
              returned: rows.length,
              truncated,
              hasMore: pageable && (truncated || more),
              ...(ambiguous !== undefined ? { ambiguous } : {}),
            },
            value: rows,
          },
        }
      }),
  )

  server.registerTool(
    'get_entity',
    {
      title: 'Get entity',
      description:
        'Fetch one entity by key (Ref_Key GUID) — the right way to look up a record by id. For several ids, call this once per id rather than one query with a long "Ref_Key eq … or …" filter (1С rejects over-long URLs with HTTP 404). For a projection or $expand of a single record, use query with filter "Ref_Key eq guid\'…\'".',
      inputSchema: {
        connection: z.string().describe('Connection name'),
        entitySet: z.string().describe('Entity set, e.g. Catalog_Валюты'),
        key: z
          .string()
          .regex(GUID_SHAPE, 'key must be a Ref_Key GUID (8-4-4-4-12 hex)')
          .describe('Entity key — the Ref_Key GUID (8-4-4-4-12 hex); anything else is rejected'),
        compact: z
          .boolean()
          .optional()
          .describe(
            'Drop 1С "*_Type" annotation companions and @odata noise to save space. Caveat: also removes composite-type discriminators like Value_Type/Ref_Type.',
          ),
      },
    },
    async ({ connection, entitySet, key, compact }, { signal }) =>
      toolResult(async () => {
        const { client } = await pool.get(connection)
        const entity = await client.entity<UntypedEntity>(entitySet, key).get({ signal })
        const cleaned = compact === true ? stripNoise(entity) : entity
        // Cap oversized string fields (e.g. a base64 ValueStorage) first.
        const shaped = capLongStrings(cleaned, limits.maxBytes)
        // A wide entity (many fields / large tabular parts) can still exceed the
        // budget, and there are no rows to drop — refuse rather than overflow.
        const bytes = Buffer.byteLength(JSON.stringify(toJsonSafe(shaped)), 'utf8')
        if (bytes > limits.maxBytes) {
          return {
            summary: `${entitySet}(${key}) is ~${bytes} bytes — over the ~${limits.maxBytes}-byte budget. Use query with filter "Ref_Key eq guid'${key}'" and a narrow select (or select "**" to drop tabular parts).`,
            data: { connection, entitySet, key, truncated: true, bytes },
          }
        }
        return { summary: `Fetched ${entitySet}(${key}).`, data: { connection, entitySet, key, entity: shaped } }
      }),
  )

  server.registerTool(
    'count',
    {
      title: 'Count rows',
      description: 'Count rows in an entity set matching an optional raw OData $filter.',
      inputSchema: {
        connection: z.string().describe('Connection name'),
        entitySet: z.string().describe('Entity set, e.g. Document_РеализацияТоваровУслуг'),
        filter: z.string().optional().describe(`Raw OData $filter expression. ${INT64_FILTER_HINT}`),
      },
    },
    async ({ connection, entitySet, filter }, { signal }) =>
      toolResult(async () => {
        const { client } = await pool.get(connection)
        const q = applyQueryOptions(client.query<UntypedEntity>(entitySet), { filter })
        const total = await q.count({ signal })
        return { summary: `${total} row(s) in ${entitySet}.`, data: { connection, entitySet, count: total } }
      }),
  )

  server.registerTool(
    'register_query',
    {
      title: 'Query register virtual table',
      description:
        'Server-side analytics on a 1С register — stock balances, period turnovers/sales totals, slices. 1С aggregates by the register dimensions and returns pre-summed rows; prefer this over query on raw "*_RecordType" records for totals/by-dimension breakdowns. On balance/turnovers/balanceAndTurnovers/drCrTurnovers select may also roll the rows up over the selected dimensions — but whether 1С does depends on the 1С configuration: on some bases the rows come rolled up (e.g. on a БП AccountingRegister turnovers, select ["Account_Key","СуммаTurnoverDr","СуммаTurnoverCr"] gives one row per account), on others they come back un-rolled, one per full set of dimensions (e.g. УТ AccumulationRegister_ТоварыНаСкладах balance) — then sum them yourself, and total (1С\'s count, rolled up) is below the number of rows: page on while hasMore holds, until a page comes back short or empty, rather than by total. On slices and recordsWithExtDimensions select only picks fields. dimensions (the Dimensions parameter of the virtual table) limits which dimensions the table is built over — select can only group by those. condition/accountCondition restrict the records the table is computed from (extDimensions takes neither); filter restricts the resulting rows. Tables: balance/turnovers/balanceAndTurnovers (accumulation), sliceFirst/sliceLast (information), drCrTurnovers/extDimensions/recordsWithExtDimensions (accounting). Dates are ISO 8601 in the 1С server time unless they carry Z or an offset. Paginated via top/skip on the 1С server: each call reads one page and, in a parallel request, 1С\'s total (1С computes the whole virtual table for each, so a big table costs seconds per page — and a deep skip more than the first; narrow with condition/period/select rather than paging through it; on data changing meanwhile the total and the page can briefly disagree). orderBy sorts on the server (costs time on a big table) — with top it gives a server-side top-N, e.g. orderBy [{"field":"СуммаTurnoverDr","dir":"desc"}], top 10. Without orderBy rows come in 1С\'s own order: in tests it stayed the same from page to page, but 1С does not promise that — when pages must not overlap or skip rows, pass orderBy over fields that identify a row (e.g. the selected dimensions). ' +
        ambiguousDoc('register_query'),
      inputSchema: {
        connection: z.string().describe('Connection name'),
        register: z.string().describe('Register entity set, e.g. AccumulationRegister_ТоварыНаСкладах'),
        table: z.enum(REGISTER_TABLES).describe('Virtual table to query'),
        period: z
          .string()
          .optional()
          .describe(
            'ISO date or date-time — point in time for balance/slice (range tables: taken as range start). Without Z/offset it is the 1С server time (the connection serverTimezone). A bare date is the START of that day (00:00:00): balance on it is the state before the movements of that day; for the state at the end of a day pass T23:59:59.',
          ),
        periodFrom: z
          .string()
          .optional()
          .describe(
            'ISO date or date-time — range start (StartPeriod) for the turnovers tables and recordsWithExtDimensions. Without Z/offset it is the 1С server time; a bare date is the start of that day (00:00:00).',
          ),
        periodTo: z
          .string()
          .optional()
          .describe(
            'ISO date or date-time — range end (EndPeriod) for the turnovers tables and recordsWithExtDimensions. Without Z/offset it is the 1С server time; a bare date is the END of that day (23:59:59), so periodFrom 2026-01-01 + periodTo 2026-01-31 is the whole of January.',
          ),
        condition: z
          .string()
          .optional()
          .describe(`Raw OData condition expression on the register records. ${INT64_FILTER_HINT}`),
        dimensions: z.string().optional().describe('Comma-separated dimension names'),
        accountCondition: z
          .string()
          .optional()
          .describe('AccountingRegister: condition on the (main) account, e.g. "Account_Key eq guid\'…\'"'),
        balancedAccountCondition: z
          .string()
          .optional()
          .describe('drCrTurnovers: condition on the corresponding/balanced account'),
        extraDimensions: z.string().optional().describe('AccountingRegister: ext-dimension condition'),
        balancedExtraDimensions: z
          .string()
          .optional()
          .describe('drCrTurnovers: ext-dimension condition for the corresponding account'),
        select: z
          .array(z.string())
          .optional()
          .describe(
            'Fields to return ($select). On balance/turnovers/balanceAndTurnovers/drCrTurnovers 1С MAY also roll the rows up over the selected dimensions, summing the resources — depending on the 1С configuration: rolled up on e.g. БП AccountingRegister turnovers, NOT on e.g. УТ ТоварыНаСкладах balance. When the selected dimensions repeat across rows, the rows came un-rolled: sum them yourself (total may then be below the number of rows). Include the resources you need (e.g. "КоличествоBalance", "СуммаTurnoverDr").',
          ),
        filter: z
          .string()
          .optional()
          .describe(
            `Raw OData $filter on the resulting rows, e.g. "СуммаTurnoverDr gt 100000". Use condition/accountCondition to restrict the records the table is computed from. ${INT64_FILTER_HINT}`,
          ),
        orderBy: z
          .array(z.object({ field: z.string(), dir: z.enum(['asc', 'desc']).optional() }))
          .optional()
          .describe(
            'Sort the resulting rows on the 1С server ($orderby, applied in order; dir defaults to asc). Costs 1С time on a big table. With top it gives the top-N, e.g. [{"field":"СуммаTurnoverDr","dir":"desc"}].',
          ),
        top: z.number().int().optional().describe('Max rows to return this page (server-capped; omit for the default)'),
        skip: z.number().int().min(0).optional().describe('Offset for pagination (default 0)'),
        compact: z
          .boolean()
          .optional()
          .describe(
            'Drop 1С "*_Type" annotation companions and @odata noise to save space. Caveat: also removes composite-type discriminators like Value_Type/Ref_Type, so omit it when you need to know which entity a "*_Key" points to.',
          ),
      },
    },
    async (args, { signal }) =>
      toolResult(async () => {
        const { client } = await pool.get(args.connection)
        // One page per call, paged by 1С itself ($skip/$top), with the exact
        // total from the table's /$count alongside — never the whole virtual
        // table (#192).
        const offset = args.skip ?? 0
        const limit = clampTop(args.top, limits)
        const page = await runRegisterTable(
          client.register(args.register),
          cleanRegisterArgs(args),
          { ...readOptions(args), top: limit, ...(offset > 0 ? { skip: offset } : {}), count: true, signal },
          client.serverTimezone,
        )
        const total = page.count
        // extDimensions takes no condition or period: only its system options narrow it.
        const narrowBy = args.table === 'extDimensions' ? 'filter or select' : 'condition, period, filter or select'
        const {
          value,
          more,
          ambiguous,
          note: pageNote,
        } = placePage(page.value, limit, offset, total, `narrow with ${narrowBy}`)
        const pageable = ambiguous === undefined
        // 1С may count a $select as rolled up while returning its rows un-rolled:
        // once a page's rows outrun the count it is no guide to whether more remain.
        const countNote =
          pageable && value.length > 0 && page.value.length <= limit && offset + value.length > total
            ? ` ⚠ 1С counted ${total} row(s) but returned rows past that — with this select its count is not the number of rows; page on while hasMore is true.`
            : ''
        const { rows, truncated } = shapeRows(value, args.compact, limits)
        const note = truncationNote(
          truncated,
          rows.length,
          value.length,
          limits,
          `narrow with ${narrowBy}${pageable ? ', set compact:true, or page with skip' : ', or set compact:true'}`,
        )
        return {
          summary: `${rows.length} row(s) of ${total} total from ${args.register}.${args.table}.${note}${pageNote}${countNote}`,
          data: {
            connection: args.connection,
            register: args.register,
            table: args.table,
            total,
            pagination: {
              skip: offset,
              top: limit,
              returned: rows.length,
              truncated,
              hasMore: pageable && (truncated || more),
              ...(ambiguous !== undefined ? { ambiguous } : {}),
            },
            rows,
          },
        }
      }),
  )
}

/**
 * Strict ISO-8601: a date `2024-01-01`, or a date-time
 * `2024-01-01T00:00(:00(.sss))` with an optional zone `Z` / `±hh:mm`. A space
 * may stand for the `T`.
 */
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

/**
 * Parse a register period. A value WITH a zone (`Z` / `±hh:mm`) is that
 * instant. A value without one — a bare date or a naive date-time — is wall
 * time on the 1С server: read in the connection's `serverTimezone`, the same
 * conversion the client applies to naive date-times in 1С responses. A bare
 * date is the start of that server day, or its last second where `bareDateAs`
 * is `'end'` (a range end: `periodTo`). (`new Date()` would read a naive date-time in
 * the MCP host's zone and a bare date as UTC midnight — both shift the period
 * off the server's day.) Impossible calendar values (`2026-02-30`, `25:00`) are
 * rejected rather than rolled over.
 */
function toDate(
  iso: string | undefined,
  serverTimezone: string,
  bareDateAs: 'start' | 'end' = 'start',
): Date | undefined {
  if (iso === undefined) return undefined
  const trimmed = iso.trim()
  const m = ISO_DATE_RE.exec(trimmed)
  if (m === null || !isRealDateTime(m)) {
    throw new Error(
      `Invalid ISO date: "${iso}" (expected YYYY-MM-DD or YYYY-MM-DDTHH:mm[:ss], optionally with Z or an offset like +03:00; ` +
        `without one it is read as the 1С server's time, ${serverTimezone})`,
    )
  }
  // A bare date is a whole server day: its start, or — as a range end — its last second (1С dates are second-precision).
  const [, y, mo, d, time, minute = '00', second = '00', frac = '', zone] = m
  const bareDay = bareDateAs === 'end' ? ['23', '59', '59'] : ['00', '00', '00']
  const [hh, mi, ss] = time === undefined ? bareDay : [time, minute, second]
  const local = `${y}-${mo}-${d}T${hh}:${mi}:${ss}`
  let date: Date | undefined
  if (zone !== undefined) {
    date = new Date(`${local}${frac}${zone}`)
    // The instant must also be a 1С date on the server, as it is sent there in serverTimezone.
    if (!Number.isNaN(date.getTime()) && !isServerDate(date, serverTimezone)) date = undefined
  } else {
    date = strictInZone(`${local}${frac}`, serverTimezone)
    // A bare day whose midnight a DST switch skips starts at the switch (e.g. America/Sao_Paulo, 2018-11-04:
    // 01:00); one whose last second it skips ends a second before the next day starts (America/Nuuk, 2024-03-30).
    if (date === undefined && time === undefined) {
      date =
        bareDateAs === 'start' ? switchedDayStart(`${y}-${mo}-${d}`, serverTimezone) : switchedDayEnd(m, serverTimezone)
    }
  }
  if (date === undefined || Number.isNaN(date.getTime())) {
    throw new Error(
      `Invalid ISO date: "${iso}" (no such instant: a local time a daylight-saving switch skips in ${serverTimezone}, ` +
        `an impossible offset, or a year outside 0001–9999 in ${serverTimezone})`,
    )
  }
  return date
}

/**
 * `parseInZone` refusing a wall time the zone skips (the spring-forward gap):
 * that has no instant, and the client's `'compatible'` rule would move it
 * forward, shifting the period boundary. `undefined` for it and for anything
 * else `parseInZone` refuses (a year outside 0001–9999). A time the zone
 * passes twice is the earlier instant.
 */
function strictInZone(naive: string, zone: string): Date | undefined {
  try {
    return parseInZone(naive, zone, { disambiguation: 'reject' })
  } catch (err) {
    if (err instanceof InvalidArgumentError && err.argument === 'naive') return undefined
    throw err
  }
}

/**
 * The first instant of a server day whose midnight a daylight-saving switch
 * skips: the switch itself — 01:00 in America/Sao_Paulo on 2018-11-04, 00:15
 * in Asia/Kathmandu on 1986-01-01. `undefined` where the zone skips the whole
 * day (Pacific/Apia, 2011-12-30).
 */
function switchedDayStart(day: string, zone: string): Date | undefined {
  // 'compatible' moves midnight forward by the gap: on that day (or past it), never before the switch.
  let hi: number
  try {
    hi = parseInZone(`${day}T00:00:00`, zone).getTime()
  } catch (err) {
    if (err instanceof InvalidArgumentError && err.argument === 'naive') return undefined // a year outside 0001–9999
    throw err
  }
  if (formatInZone(new Date(hi), zone).slice(0, 10) !== day) return undefined
  // A day earlier is on the previous day; narrow to the first second whose wall-clock is on `day`.
  let lo = hi - 86_400_000
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000
    if (formatInZone(new Date(mid), zone).slice(0, 10) >= day) hi = mid
    else lo = mid
  }
  return new Date(hi)
}

/**
 * The last second of a server day whose 23:59:59 a daylight-saving switch
 * skips: a second before the next day starts. `undefined` where the next day
 * has no start either (a year past 9999, a whole day skipped).
 */
function switchedDayEnd(m: RegExpExecArray, zone: string): Date | undefined {
  const [, y, mo, d] = m
  const next = new Date(0)
  next.setUTCFullYear(Number(y), Number(mo) - 1, Number(d) + 1)
  const day = `${String(next.getUTCFullYear()).padStart(4, '0')}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`
  const start = strictInZone(`${day}T00:00:00`, zone) ?? switchedDayStart(day, zone)
  if (start === undefined) return undefined
  const end = new Date(start.getTime() - 1000)
  // A day the zone skips whole has no last second: this one would be the day before's.
  return formatInZone(end, zone).slice(0, 10) === `${y}-${mo}-${d}` ? end : undefined
}

/** Whether `date` reads as a 1С date (years 0001–9999) in the server's zone. */
function isServerDate(date: Date, zone: string): boolean {
  try {
    formatInZone(date, zone)
    return true
  } catch (err) {
    if (err instanceof InvalidArgumentError && err.argument === 'date') return false
    throw err
  }
}

/** Whether the matched fields name a real calendar day and clock time (no `Date` rollover). */
function isRealDateTime(m: RegExpExecArray): boolean {
  const [, y, mo, d, hh = '0', mi = '0', ss = '0'] = m
  const [year, month, day] = [Number(y), Number(mo), Number(d)]
  // setUTCFullYear, not Date.UTC: the latter maps years 0–99 to 1900–1999.
  const probe = new Date(0)
  probe.setUTCFullYear(year, month - 1, day)
  const dayOk = probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
  return dayOk && Number(hh) <= 23 && Number(mi) <= 59 && Number(ss) <= 59
}

/** Build a { from?, to? } range from periodFrom/periodTo; a lone `period` is the start. */
function rangeFromArgs(args: RegisterQueryArgs, tz: string): { from?: Date; to?: Date } | undefined {
  const from = toDate(args.periodFrom, tz) ?? toDate(args.period, tz)
  const to = toDate(args.periodTo, tz, 'end')
  if (from === undefined && to === undefined) return undefined
  const range: { from?: Date; to?: Date } = {}
  if (from !== undefined) range.from = from
  if (to !== undefined) range.to = to
  return range
}

function balanceArgs(args: RegisterQueryArgs, tz: string): BalanceArgs {
  const a: BalanceArgs = {}
  const period = toDate(args.period, tz)
  if (period !== undefined) a.Period = period
  if (args.condition !== undefined) a.Condition = args.condition
  if (args.dimensions !== undefined) a.Dimensions = args.dimensions
  if (args.accountCondition !== undefined) a.AccountCondition = args.accountCondition
  if (args.extraDimensions !== undefined) a.ExtraDimensions = args.extraDimensions
  return a
}

function turnoversArgs(args: RegisterQueryArgs, tz: string): TurnoversArgs {
  // Turnovers/balanceAndTurnovers are intervals (StartPeriod/EndPeriod), no point form.
  const a: TurnoversArgs = {}
  const range = rangeFromArgs(args, tz)
  if (range !== undefined) a.Period = range
  if (args.condition !== undefined) a.Condition = args.condition
  if (args.dimensions !== undefined) a.Dimensions = args.dimensions
  if (args.accountCondition !== undefined) a.AccountCondition = args.accountCondition
  if (args.extraDimensions !== undefined) a.ExtraDimensions = args.extraDimensions
  return a
}

function sliceArgs(args: RegisterQueryArgs, tz: string): SliceArgs {
  const a: SliceArgs = {}
  const period = toDate(args.period, tz)
  if (period !== undefined) a.Period = period
  if (args.condition !== undefined) a.Condition = args.condition
  return a
}

function drCrTurnoversArgs(args: RegisterQueryArgs, tz: string): DrCrTurnoversArgs {
  const a: DrCrTurnoversArgs = {}
  const range = rangeFromArgs(args, tz)
  if (range !== undefined) a.Period = range
  if (args.condition !== undefined) a.Condition = args.condition
  if (args.accountCondition !== undefined) a.AccountCondition = args.accountCondition
  if (args.balancedAccountCondition !== undefined) a.BalancedAccountCondition = args.balancedAccountCondition
  if (args.dimensions !== undefined) a.Dimensions = args.dimensions
  if (args.extraDimensions !== undefined) a.ExtraDimensions = args.extraDimensions
  if (args.balancedExtraDimensions !== undefined) a.BalancedExtraDimensions = args.balancedExtraDimensions
  return a
}

function recordsWithExtDimensionsArgs(args: RegisterQueryArgs, tz: string): RecordsWithExtDimensionsArgs {
  const a: RecordsWithExtDimensionsArgs = {}
  const range = rangeFromArgs(args, tz)
  if (range !== undefined) a.Period = range
  if (args.condition !== undefined) a.Condition = args.condition
  return a
}

/**
 * Trim the optional string FI params and drop blank ones, so a whitespace-only
 * value (e.g. `condition: "   "`) is treated as "not provided" rather than
 * dispatched as an empty `Condition=` the register would reject. Date params go
 * through {@link toDate} (which trims, validates and reads them in the server's
 * zone) and need no cleaning here.
 */
function cleanRegisterArgs(args: RegisterQueryArgs): RegisterQueryArgs {
  const {
    condition,
    dimensions,
    accountCondition,
    balancedAccountCondition,
    extraDimensions,
    balancedExtraDimensions,
    ...rest
  } = args
  const opt = (key: string, value: string | undefined): Record<string, string> => {
    const trimmed = value?.trim()
    return trimmed !== undefined && trimmed !== '' ? { [key]: trimmed } : {}
  }
  return {
    ...rest,
    ...opt('condition', condition),
    ...opt('dimensions', dimensions),
    ...opt('accountCondition', accountCondition),
    ...opt('balancedAccountCondition', balancedAccountCondition),
    ...opt('extraDimensions', extraDimensions),
    ...opt('balancedExtraDimensions', balancedExtraDimensions),
  }
}

/**
 * The `$select` / `$filter` / `$orderby` system options of a register call,
 * passed through as given — the client's `ReadFiOptions` owns the rule that
 * blank values send nothing.
 */
function readOptions(args: {
  select?: string[] | undefined
  filter?: string | undefined
  orderBy?: { field: string; dir?: 'asc' | 'desc' | undefined }[] | undefined
}): ReadFiOptions {
  return {
    ...(args.select !== undefined ? { select: args.select } : {}),
    ...(args.filter !== undefined ? { filter: args.filter } : {}),
    ...(args.orderBy !== undefined ? { orderBy: args.orderBy } : {}),
  }
}

/** Dispatch a register virtual-table call. Each arg builder is a small pure function. */
function runRegisterTable(
  reg: RegisterHelper<unknown>,
  args: RegisterQueryArgs,
  opts: ReadFiCountOptions,
  tz: string,
): Promise<ReadFiPage<Record<string, unknown>>> {
  switch (args.table) {
    case 'balance':
      return reg.balance(balanceArgs(args, tz), opts)
    case 'turnovers':
      return reg.turnovers(turnoversArgs(args, tz), opts)
    case 'balanceAndTurnovers':
      return reg.balanceAndTurnovers(turnoversArgs(args, tz), opts)
    case 'sliceFirst':
      return reg.sliceFirst(sliceArgs(args, tz), opts)
    case 'sliceLast':
      return reg.sliceLast(sliceArgs(args, tz), opts)
    case 'drCrTurnovers':
      return reg.drCrTurnovers(drCrTurnoversArgs(args, tz), opts)
    case 'extDimensions':
      return reg.extDimensions(opts)
    case 'recordsWithExtDimensions':
      return reg.recordsWithExtDimensions(recordsWithExtDimensionsArgs(args, tz), opts)
  }
}
