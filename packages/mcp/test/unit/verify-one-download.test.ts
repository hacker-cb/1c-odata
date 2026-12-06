import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAdd } from '../../src/commands/add.js'
import { runSetCredentials } from '../../src/commands/set-credentials.js'
import { loadConfig, saveConfig, schemaStoreDir } from '../../src/config.js'
import { ConnectionPool } from '../../src/connection-pool.js'
import { upsertConnection } from '../../src/connections.js'
import { FileConnectionSource } from '../../src/file-connection-source.js'
import { dataDirSchemaOptions } from '../../src/schema-store.js'
import { SecretStore } from '../../src/secret-store.js'
import { registerManagementTools } from '../../src/tools/management.js'
import { isMetadata, oneCResponse } from '../fixtures/one-c.js'

// Isolate from the real OS keychain.
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    getPassword(): string | null {
      return null
    }
    setPassword(): void {}
    deletePassword(): boolean {
      return false
    }
  },
}))

const BASE = 'http://1c.test/odata/standard.odata'
/** The password the stubbed 1С accepts for `u` and `u2`; any other answers 401. */
let accepted: string
let dir: string
/** Every request the stubbed 1С received: `root` (the probe) or `metadata`, with its password. */
let hits: Array<{ kind: 'root' | 'metadata'; password: string }>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-verify-once-'))
  hits = []
  accepted = 'pw'
  vi.stubEnv('ONEC_C_PASSWORD', '')
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    const decoded = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString('utf8')
    const password = decoded.slice(decoded.indexOf(':') + 1)
    hits.push({ kind: isMetadata(url) ? 'metadata' : 'root', password })
    if (password !== accepted) return new Response('Unauthorized', { status: 401 })
    return oneCResponse(url)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const downloads = () => hits.filter((h) => h.kind === 'metadata').length

/** `name` saved as a person's `add` saves it: `BASE`, login `u`, password `pw`. */
const upsertConnectionFor = (name: string) =>
  upsertConnection({
    dataDir: dir,
    name,
    baseUrl: BASE,
    login: 'u',
    serverTimezone: 'UTC',
    password: 'pw',
    insecure: true,
  })

/** The server's pool over the data directory, as `serve` builds it. */
const serverPool = () =>
  new ConnectionPool(new FileConnectionSource({ dataDir: dir, insecure: true }), {
    schemas: dataDirSchemaOptions(dir, () => {}),
  })

async function tools(pool: ConnectionPool) {
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerManagementTools(server, pool, { dataDir: dir, insecure: true })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const mcp = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)])
  return {
    call: (name: string, args: Record<string, unknown>) => mcp.callTool({ name, arguments: args }),
    close: () => Promise.all([mcp.close(), server.close()]),
  }
}

describe('a connection check costs one $metadata download, shared with the first read (#386)', () => {
  it('the CLI add downloads it once into the data directory; the server reads it from there', async () => {
    await runAdd({ dataDir: dir, insecure: true, name: 'c', url: BASE, login: 'u', password: 'pw', timezone: 'UTC' })
    expect(hits.map((h) => h.kind)).toEqual(['root', 'metadata'])
    expect(readdirSync(schemaStoreDir(dir)).filter((f) => f.endsWith('.json'))).toHaveLength(1)
    // Another process — the server — on the same data directory.
    const { client } = await serverPool().get('c')
    expect(client.metadataIndex.schemaNamespace).toBe('StandardODATA')
    expect(downloads()).toBe(1)
  })

  it('add_connection downloads it once; the connection’s first read takes it from memory', async () => {
    const pool = serverPool()
    const { call, close } = await tools(pool)
    const res = await call('add_connection', {
      connection: 'c',
      baseUrl: BASE,
      login: 'u',
      password: 'pw',
      serverTimezone: 'UTC',
    })
    await close()
    expect(res.isError).toBeFalsy()
    await pool.get('c')
    expect(hits.map((h) => h.kind)).toEqual(['root', 'metadata'])
  })

  it('a new password is checked by the probe alone — the schema of its root and login is kept', async () => {
    const pool = serverPool()
    const { call, close } = await tools(pool)
    await call('add_connection', { connection: 'c', baseUrl: BASE, login: 'u', password: 'pw', serverTimezone: 'UTC' })
    accepted = 'rotated'
    const res = await call('set_credentials', { connection: 'c', password: 'rotated' })
    await close()
    expect(res.isError).toBeFalsy()
    expect(hits.slice(-1)).toEqual([{ kind: 'root', password: 'rotated' }])
    expect(downloads()).toBe(1)
  })

  it('a wrong password is refused even where the schema is in hand, and nothing is saved', async () => {
    const pool = serverPool()
    const { call, close } = await tools(pool)
    await call('add_connection', { connection: 'c', baseUrl: BASE, login: 'u', password: 'pw', serverTimezone: 'UTC' })
    const res = await call('set_credentials', { connection: 'c', password: 'wrong' })
    await close()
    expect(res.isError).toBe(true)
    expect(hits.slice(-1)).toEqual([{ kind: 'root', password: 'wrong' }])
    expect(downloads()).toBe(1)
    const stored = loadConfig(dir).connections.c
    expect((await new SecretStore({ dataDir: dir, insecure: true }).read('c', stored))?.password).toBe('pw')
  })

  it('a cancelled check ends the download it started; a read that joined it loads once more (#236)', async () => {
    const pool = serverPool()
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      if (isMetadata(url) && first) {
        first = false
        hits.push({ kind: 'metadata', password: 'pw' })
        // The first download hangs until its signal aborts.
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          void held
        })
      }
      hits.push({ kind: isMetadata(url) ? 'metadata' : 'root', password: 'pw' })
      return oneCResponse(url)
    })
    const controller = new AbortController()
    const conn = { baseUrl: BASE, auth: { username: 'u', password: 'pw' }, serverTimezone: 'UTC' }
    const check = pool.loadSchema(conn, controller.signal)
    await vi.waitFor(() => expect(downloads()).toBe(1))
    // A read of a configured connection of the same root, login and password joins that download.
    await upsertConnectionFor('c')
    const gets = vi.spyOn(pool.schemas, 'get')
    const read = pool.get('c')
    // The read has reached the source while the download hangs: it joins it.
    await vi.waitFor(() => expect(gets).toHaveBeenCalledTimes(1))
    controller.abort('cancelled')
    await expect(check).rejects.toBe('cancelled')
    const { client } = await read
    expect(client.metadataIndex.schemaNamespace).toBe('StandardODATA')
    expect(downloads()).toBe(2)
    release()
  })

  it('a check that joined another’s download goes on when that one is cancelled', async () => {
    const pool = serverPool()
    let first = true
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      hits.push({ kind: isMetadata(url) ? 'metadata' : 'root', password: 'pw' })
      if (isMetadata(url) && first) {
        first = false
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        })
      }
      return oneCResponse(url)
    })
    const conn = { baseUrl: BASE, auth: { username: 'u', password: 'pw' }, serverTimezone: 'UTC' }
    const cancelled = new AbortController()
    const gets = vi.spyOn(pool.schemas, 'get')
    const one = pool.loadSchema(conn, cancelled.signal)
    await vi.waitFor(() => expect(downloads()).toBe(1))
    const two = pool.loadSchema(conn, new AbortController().signal)
    await vi.waitFor(() => expect(gets).toHaveBeenCalledTimes(2))
    cancelled.abort('cancelled')
    await expect(one).rejects.toBe('cancelled')
    expect((await two).index.schemaNamespace).toBe('StandardODATA')
    expect(downloads()).toBe(2)
  })

  it('a change refused after its check lets go of the schema the check loaded (#386)', async () => {
    const pool = serverPool()
    const { call, close } = await tools(pool)
    await call('add_connection', { connection: 'c', baseUrl: BASE, login: 'u', password: 'pw', serverTimezone: 'UTC' })
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      // Another process re-points `c` while its new login is checked: the write is refused (#273).
      if (isMetadata(url)) {
        const config = loadConfig(dir)
        const c = config.connections.c
        if (c !== undefined)
          saveConfig(dir, { ...config, connections: { c: { ...c, baseUrl: 'http://elsewhere.test/odata' } } })
      }
      return real(url, init)
    })
    const res = await call('set_credentials', { connection: 'c', login: 'u2', password: 'pw' })
    await close()
    expect(res.isError).toBe(true)
    expect(pool.schemas.peek({ baseUrl: BASE, auth: { username: 'u2', password: '' } })).toBeUndefined()
  })

  it('the CLI set-credentials of a stored schema’s connection: the probe, no download', async () => {
    await runAdd({ dataDir: dir, insecure: true, name: 'c', url: BASE, login: 'u', password: 'pw', timezone: 'UTC' })
    accepted = 'rotated'
    await runSetCredentials({ dataDir: dir, insecure: true, name: 'c', password: 'rotated' })
    expect(hits.map((h) => h.kind)).toEqual(['root', 'metadata', 'root'])
  })

  it('a new login is another schema key: the probe and one download', async () => {
    await runAdd({ dataDir: dir, insecure: true, name: 'c', url: BASE, login: 'u', password: 'pw', timezone: 'UTC' })
    await runSetCredentials({ dataDir: dir, insecure: true, name: 'c', login: 'u2', password: 'pw' })
    expect(hits.map((h) => h.kind)).toEqual(['root', 'metadata', 'root', 'metadata'])
  })
})
