import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildMetadataIndex, SchemaSource } from '@1c-odata/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dataDirSchemaOptions, FileSchemaStore } from '../../src/schema-store.js'

const EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="StandardODATA">
      <EntityType Name="Catalog_Валюты">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Description" Type="Edm.String" Nullable="true"/>
      </EntityType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Catalog_Валюты" EntityType="StandardODATA.Catalog_Валюты"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

const conn = {
  baseUrl: 'http://h/base/odata/standard.odata',
  auth: { username: 'Иванов', password: 'pw' },
  serverTimezone: 'Europe/Moscow',
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-schemas-'))
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

const sha = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex')
const files = (at: string) => readdirSync(at).sort()
/** A `fetch` answering every `$metadata` with {@link EDMX}, counting the downloads. */
function edmxFetch() {
  const fetch = vi.fn(async () => new Response(EDMX, { status: 200, headers: { 'Content-Type': 'application/xml' } }))
  return fetch
}

describe('FileSchemaStore', () => {
  it('names the file by the hash of the key — the user name never shows in the directory', async () => {
    const store = new FileSchemaStore({ dir: join(dir, 'schemas') })
    const key = JSON.stringify(['http://h/base/odata/standard.odata', 'Иванов'])
    await store.set(key, 'value')
    expect(files(join(dir, 'schemas'))).toEqual([`${sha(key)}.json`])
    expect(store.pathOf(key)).toBe(join(dir, 'schemas', `${sha(key)}.json`))
    expect(await store.get(key)).toBe('value')
  })

  it('reads a key never written as undefined, the directory missing too', async () => {
    const store = new FileSchemaStore({ dir: join(dir, 'none') })
    expect(await store.get('k')).toBeUndefined()
  })

  it('replaces the value whole and leaves no temp file behind', async () => {
    const store = new FileSchemaStore({ dir })
    await store.set('k', 'one')
    await store.set('k', 'two')
    expect(await store.get('k')).toBe('two')
    expect(files(dir)).toEqual([`${sha('k')}.json`])
  })

  it.skipIf(process.platform === 'win32')('writes the directory 0700 and the files 0600', async () => {
    const at = join(dir, 'schemas')
    const store = new FileSchemaStore({ dir: at })
    await store.set('k', 'v')
    expect(statSync(at).mode & 0o777).toBe(0o700)
    expect(statSync(store.pathOf('k')).mode & 0o777).toBe(0o600)
  })

  it.skipIf(process.platform === 'win32')('throws a read failure other than a missing file', async () => {
    const store = new FileSchemaStore({ dir })
    // A directory where the file should be.
    mkdirSync(store.pathOf('k'))
    await expect(store.get('k')).rejects.toThrow(/is not a regular file/)
  })

  it.skipIf(process.platform === 'win32')('refuses a symlink at the path instead of reading its target', async () => {
    const store = new FileSchemaStore({ dir })
    const secret = join(dir, 'elsewhere.txt')
    writeFileSync(secret, 'not a schema')
    symlinkSync(secret, store.pathOf('k'))
    await expect(store.get('k')).rejects.toThrow()
  })

  it.skipIf(process.platform === 'win32')('brings a directory already standing with a wider mode to 0700', async () => {
    const at = join(dir, 'schemas')
    mkdirSync(at, { mode: 0o755 })
    chmodSync(at, 0o755)
    await new FileSchemaStore({ dir: at }).set('k', 'v')
    expect(statSync(at).mode & 0o777).toBe(0o700)
  })

  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO at the path at once instead of waiting for a writer',
    async () => {
      const store = new FileSchemaStore({ dir })
      execFileSync('mkfifo', [store.pathOf('k')])
      await expect(store.get('k')).rejects.toThrow(/is not a regular file/)
    },
  )

  it('fails a write it cannot rename into place and removes its temp file', async () => {
    const store = new FileSchemaStore({ dir })
    mkdirSync(store.pathOf('k'))
    writeFileSync(join(store.pathOf('k'), 'inside'), 'x')
    await expect(store.set('k', 'v')).rejects.toThrow()
    expect(files(dir)).toEqual([`${sha('k')}.json`])
  })

  it('deletes, after a write, schema files past maxAge and temp files over an hour old — no others', async () => {
    const store = new FileSchemaStore({ dir, maxAge: 1000 })
    const old = Date.now() / 1000 - 7200
    const stale = join(dir, `${sha('stale')}.json`)
    const fresh = join(dir, `${sha('fresh')}.json`)
    const abandoned = join(dir, `${sha('x')}.json.123.abcdef012345.tmp`)
    const recentTmp = join(dir, `${sha('y')}.json.123.abcdef012345.tmp`)
    const foreign = join(dir, 'notes.json')
    for (const f of [stale, fresh, abandoned, recentTmp, foreign]) writeFileSync(f, 'x')
    for (const f of [stale, abandoned, foreign]) utimesSync(f, old, old)
    await store.set('k', 'v')
    expect(files(dir)).toEqual(
      [`${sha('k')}.json`, `${sha('fresh')}.json`, `${sha('y')}.json.123.abcdef012345.tmp`, 'notes.json'].sort(),
    )
  })

  it('deletes no schema file by age where maxAge is left out', async () => {
    const store = new FileSchemaStore({ dir })
    const stale = join(dir, `${sha('stale')}.json`)
    writeFileSync(stale, 'x')
    utimesSync(stale, 0, 0)
    await store.set('k', 'v')
    expect(files(dir)).toContain(`${sha('stale')}.json`)
  })
})

describe('a SchemaSource over a FileSchemaStore', () => {
  it('stores a downloaded schema, and a new source (a restart) reads it without a download', async () => {
    const store = new FileSchemaStore({ dir })
    const fetch = edmxFetch()
    const first = await new SchemaSource({ store, fetch }).get(conn)
    expect(fetch).toHaveBeenCalledTimes(1)
    const again = await new SchemaSource({ store, fetch }).get(conn)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(again.loadedAt).toBe(first.loadedAt)
    expect(again.fingerprint.index).toBe(first.fingerprint.index)
    expect(again.index).toEqual(buildMetadataIndex(EDMX))
  })

  it.each([
    ['cut short', (text: string) => text.slice(0, text.length / 2)],
    ['not JSON', () => 'garbage'],
    ['of another format version', (text: string) => JSON.stringify({ ...JSON.parse(text), format: 999 })],
  ])('reads a stored file %s as a miss, downloads, and writes it over', async (_, spoil) => {
    const store = new FileSchemaStore({ dir })
    const fetch = edmxFetch()
    const { key } = await new SchemaSource({ store, fetch }).get(conn)
    const path = store.pathOf(key)
    writeFileSync(path, spoil(readFileSync(path, 'utf8')))
    const events: string[] = []
    await new SchemaSource({ store, fetch, onEvent: (e) => events.push(e.type) }).get(conn)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(events).toContain('loaded')
    // The file is whole again: a third source reads it.
    await new SchemaSource({ store, fetch }).get(conn)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('dataDirSchemaOptions', () => {
  it('keeps the schemas in <dataDir>/schemas', async () => {
    const source = new SchemaSource(dataDirSchemaOptions(dir))
    const fetch = edmxFetch()
    const { key } = await source.get(conn, { fetch })
    expect(files(join(dir, 'schemas'))).toEqual([`${sha(key)}.json`])
  })

  it.skipIf(process.platform === 'win32')('tells a store failure to warn, one line, and still answers', async () => {
    const warn = vi.fn()
    // A file where the store's directory should be: every write fails.
    writeFileSync(join(dir, 'schemas'), 'x')
    const source = new SchemaSource(dataDirSchemaOptions(dir, warn))
    const schema = await source.get(conn, { fetch: edmxFetch() })
    expect(schema.index.entitySetToType).toHaveProperty('Catalog_Валюты')
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /^1c-odata-mcp: a stored schema could not be read \(.+\) — loading it from 1С\.$/,
    )
    expect(warn.mock.calls[1]?.[0]).toMatch(
      /^1c-odata-mcp: a schema could not be stored \(.+\) — it is kept in memory only\.$/,
    )
    for (const [line] of warn.mock.calls) expect(line).not.toContain('Иванов')
  })

  it.skipIf(process.platform === 'win32')(
    'drops what an async warn rejects with — no unhandled rejection',
    async () => {
      const rejections: unknown[] = []
      const onRejection = (reason: unknown) => rejections.push(reason)
      process.on('unhandledRejection', onRejection)
      try {
        writeFileSync(join(dir, 'schemas'), 'x')
        const warn = vi.fn(async () => {
          throw new Error('log sink down')
        })
        await new SchemaSource(dataDirSchemaOptions(dir, warn)).get(conn, { fetch: edmxFetch() })
        await new Promise((r) => setTimeout(r, 20))
        expect(warn).toHaveBeenCalledTimes(2)
        expect(rejections).toEqual([])
      } finally {
        process.off('unhandledRejection', onRejection)
      }
    },
  )
})
