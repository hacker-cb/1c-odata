import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DataShape } from '@1c-odata/client'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ZodRawShape, z } from 'zod'
import { ConnectionPool } from '../../src/connection-pool.js'
import { FileConnectionSource } from '../../src/file-connection-source.js'
import { DEFAULT_LIMITS } from '../../src/limits.js'
import { registerDataTools } from '../../src/tools/data.js'

const GUID = '11111111-2222-3333-4444-555555555555'
/** 2^53 + 1: the first integer a JS number cannot hold — `Number` reads it as 2^53. */
const BIG = '9007199254740993'

const EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Catalog_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Счётчик" Type="Edm.Int64" Nullable="true"/>
        <Property Name="Дата" Type="Edm.DateTime" Nullable="true"/>
      </EntityType>
      <EntityType Name="AccumulationRegister_Товары">
        <Key><PropertyRef Name="Recorder"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
      </EntityType>
      <ComplexType Name="AccumulationRegister_Товары_Balance">
        <Property Name="КоличествоBalance" Type="Edm.Int64" Nullable="true"/>
      </ComplexType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Catalog_X" EntityType="StandardODATA.Catalog_X"/>
        <EntitySet Name="AccumulationRegister_Товары" EntityType="StandardODATA.AccumulationRegister_Товары"/>
        <FunctionImport Name="Balance" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.AccumulationRegister_Товары_Balance)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccumulationRegister_Товары"/>
        </FunctionImport>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

/** 1С's empty date: `null` under the client's default `dateMode`, the wire string under `'string'`. */
const EMPTY_DATE = '0001-01-01T00:00:00'

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

/** A 1С answering every request with an `Edm.Int64` of 2^53 + 1, as 1С sends it: a decimal string. */
function stubOneC(): void {
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = decodeURIComponent(String(input))
    if (url.endsWith('/$metadata')) return new Response(EDMX, { headers: { 'content-type': 'application/xml' } })
    if (url.includes('/$count')) return new Response('1', { headers: { 'content-type': 'text/plain' } })
    if (url.includes('/Balance(')) return json({ value: [{ КоличествоBalance: BIG }] })
    if (url.includes(`Catalog_X(guid'${GUID}')`)) return json({ Ref_Key: GUID, Счётчик: BIG, Дата: EMPTY_DATE })
    return json({ value: [{ Ref_Key: GUID, Счётчик: BIG, Дата: EMPTY_DATE }] })
  })
}

let dir: string

beforeEach(() => {
  vi.stubEnv('ONEC_C_PASSWORD', '')
  dir = mkdtempSync(join(tmpdir(), 'mcp-int64-'))
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ c: 'pw' }), { mode: 0o600 })
  stubOneC()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>

/** The data tools over a real pool, client and parser; only `fetch` is stubbed. */
/**
 * A host's own ConnectionSource handing each stored shape out as an object whose keys are getters on its
 * prototype — no own enumerable key at all.
 */
function viaGetters(source: FileConnectionSource): FileConnectionSource {
  const getBase = source.getBase.bind(source)
  source.getBase = async (name) => {
    const base = await getBase(name)
    if (base?.shape === undefined) return base
    const values = { ...base.shape }
    const proto = Object.defineProperties(
      {},
      Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }])),
    )
    return { ...base, shape: Object.create(proto) as DataShape }
  }
  return source
}

function tools(
  shape?: unknown,
  wrap: (source: FileConnectionSource) => FileConnectionSource = (source) => source,
): (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> {
  const conn = { baseUrl: 'http://1c.test/odata/standard.odata', login: 'u', serverTimezone: 'Europe/Moscow' }
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ connections: { c: shape === undefined ? conn : { ...conn, shape } } }),
    { mode: 0o600 },
  )
  const handlers = new Map<string, Handler>()
  const server = {
    registerTool: (
      name: string,
      config: { inputSchema: ZodRawShape },
      handler: (args: unknown, extra: { signal: AbortSignal }) => Promise<CallToolResult>,
    ) =>
      handlers.set(name, (args) =>
        handler(z.object(config.inputSchema).parse(args), { signal: new AbortController().signal }),
      ),
  } as unknown as McpServer
  registerDataTools(
    server,
    new ConnectionPool(wrap(new FileConnectionSource({ dataDir: dir, insecure: true }))),
    DEFAULT_LIMITS,
  )
  return async (name, args) => {
    const handler = handlers.get(name)
    if (handler === undefined) throw new Error(`${name} not registered`)
    const res = await handler({ connection: 'c', ...args })
    expect(res.isError, JSON.stringify(res.content)).toBeUndefined()
    // What the agent reads: the JSON text block (structuredContent carries the same).
    const text = (res.content[0] as { text: string }).text
    return JSON.parse(text.slice(text.indexOf('\n\n') + 2)) as Record<string, unknown>
  }
}

const reads: [string, Record<string, unknown>, (data: Record<string, unknown>) => unknown][] = [
  ['query', { entitySet: 'Catalog_X' }, (d) => (d.value as Record<string, unknown>[])[0]?.Счётчик],
  ['get_entity', { entitySet: 'Catalog_X', key: GUID }, (d) => (d.entity as Record<string, unknown>).Счётчик],
  [
    'register_query',
    { register: 'AccumulationRegister_Товары', table: 'balance' },
    (d) => (d.rows as Record<string, unknown>[])[0]?.КоличествоBalance,
  ],
]

describe('an Edm.Int64 past 2^53 reaches the agent exact (#316)', () => {
  it.each(reads)('%s: a connection without a shape reads it as its decimal string', async (name, args, pick) => {
    expect(pick(await tools()(name, args))).toBe(BIG)
  })

  it.each(reads)('%s: a stored shape without int64Mode still reads it as a string', async (name, args, pick) => {
    expect(pick(await tools({ dateMode: 'string' } satisfies DataShape)(name, args))).toBe(BIG)
  })

  it.each(reads)('%s: a hand-written null shape is no shape', async (name, args, pick) => {
    expect(pick(await tools(null)(name, args))).toBe(BIG)
  })

  it.each(reads)('%s: a hand-written null int64Mode is no int64Mode', async (name, args, pick) => {
    expect(pick(await tools({ int64Mode: null })(name, args))).toBe(BIG)
  })

  it("keeps the stored shape's other keys: dateMode 'string' still reads the empty date as written", async () => {
    const query = tools({ dateMode: 'string' } satisfies DataShape)
    const row = ((await query('query', { entitySet: 'Catalog_X' })).value as Record<string, unknown>[])[0]
    expect(row).toMatchObject({ Счётчик: BIG, Дата: EMPTY_DATE })
  })

  it('without a stored dateMode the empty date reads as null, as the client reads it', async () => {
    const row = ((await tools()('query', { entitySet: 'Catalog_X' })).value as Record<string, unknown>[])[0]
    expect(row).toMatchObject({ Счётчик: BIG, Дата: null })
  })

  it.each(reads)("%s: a stored int64Mode wins — 'number' rounds, as chosen", async (name, args, pick) => {
    expect(pick(await tools({ int64Mode: 'number' } satisfies DataShape)(name, args))).toBe(2 ** 53)
  })

  it.each(reads)("%s: a source's int64Mode on a prototype getter is read too", async (name, args, pick) => {
    expect(pick(await tools({ int64Mode: 'number' } satisfies DataShape, viaGetters)(name, args))).toBe(2 ** 53)
  })

  it.each(reads)(
    "%s: a stored int64Mode 'bigint' reaches the agent as its decimal string",
    async (name, args, pick) => {
      expect(pick(await tools({ int64Mode: 'bigint' } satisfies DataShape)(name, args))).toBe(BIG)
    },
  )
})
