// #346: what a codegen run takes as input is checked on every path — loadConfig, runFetch / runGenerate
// from code, generate() from @1c-odata/cli/codegen.
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InvalidArgumentError } from '@1c-odata/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { generate } from '../../src/codegen/index.js'
import { buildNameFilter } from '../../src/codegen/name-filter.js'
import { runFetch } from '../../src/commands/fetch.js'
import { runGenerate } from '../../src/commands/generate.js'
import { assertTargetNames, type CodegenTarget } from '../../src/config.js'
import { writeOneFile } from '../../src/writer.js'

const connection = {
  baseUrl: 'http://example.test/odata',
  auth: { username: 'u', password: 'p' },
  serverTimezone: 'Europe/Moscow',
}

const MIN_EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Catalog_Валюты">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

function caught(fn: () => unknown): InvalidArgumentError {
  try {
    fn()
  } catch (e) {
    if (e instanceof InvalidArgumentError) return e
    throw e
  }
  throw new Error('expected an InvalidArgumentError')
}

describe('assertTargetNames', () => {
  it.each([
    'archive/../trade',
    'a/b',
    'a\\b',
    '..',
    '.',
    '.hidden',
    'trade.',
    'a..b',
    'tr ade',
    '',
    'con',
    'NUL',
    'Com1',
    'lpt9',
    'con.trade',
    'nul.v2',
  ])('refuses the name %j', (name) => {
    const e = caught(() => assertTargetNames({ [name]: { connection } }))
    expect(e.argument).toBe('targets')
    expect(e.received).toBe(name)
  })

  it.each([
    'trade',
    'trade_v11.5',
    'bp_v3.0',
    'Торговля',
    'бух-3',
    'default',
    'console',
    'com10',
    'com0',
    'v1.2.3',
    'ёлка'.normalize('NFD'),
  ])('takes the name %j', (name) => {
    expect(() => assertTargetNames({ [name]: { connection } })).not.toThrow()
  })

  it('refuses two names one file on a case-insensitive file system — case, or NFC vs NFD', () => {
    expect(caught(() => assertTargetNames({ Trade: { connection }, trade: { connection } })).received).toBe('trade')
    const nfc = 'й'
    const nfd = 'й'.normalize('NFD')
    expect(nfd).not.toBe(nfc)
    expect(caught(() => assertTargetNames({ [nfc]: { connection }, [nfd]: { connection } })).received).toBe(nfd)
  })

  it.each([
    ['ασ', 'ας'],
    ['s1', 'ſ1'],
    ['가', '가'.normalize('NFD')],
    ['ß', 'ẞ'],
  ])('refuses %j and %j — one file once case-folded in NFC', (a, b) => {
    expect(caught(() => assertTargetNames({ [a]: { connection }, [b]: { connection } })).received).toBe(b)
  })

  it('refuses a name whose metadata/<name>.xml passes 255 bytes', () => {
    const name = 'я'.repeat(126)
    expect(caught(() => assertTargetNames({ [name]: { connection } })).message).toMatch(/too long/)
    expect(() => assertTargetNames({ ['я'.repeat(125)]: { connection } })).not.toThrow()
  })

  it('measures a decomposed name as written — the paths are built from it', () => {
    const nfd = 'é'.repeat(100).normalize('NFD') // 300 bytes as written, 200 in NFC
    expect(caught(() => assertTargetNames({ [nfd]: { connection } })).message).toMatch(/too long/)
  })

  it.each([[[{ connection }]], [null], ['trade'], [new Map()], [Object.setPrototypeOf([{ connection }], null)]])(
    'refuses targets that are no plain object — %j',
    (t) => {
      expect(caught(() => assertTargetNames(t)).argument).toBe('targets')
    },
  )
})

describe('runFetch / runGenerate with a config from code', () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), '1c-odata-targets-'))
  })
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  it('runFetch refuses a path-like target name before any download', async () => {
    const targets = { 'x/../y': { connection } } as Record<string, CodegenTarget>
    await expect(runFetch({ cwd: tmp, config: { targets } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'targets',
    })
  })

  it('runGenerate refuses an array of targets', async () => {
    const targets = [{ connection }] as unknown as Record<string, CodegenTarget>
    await expect(runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'targets',
    })
  })

  it('runGenerate refuses include: true, naming the target, and writes nothing', async () => {
    await writeOneFile(join(tmp, 'metadata/x.xml'), MIN_EDMX)
    const targets = { x: { connection, include: true } } as unknown as Record<string, CodegenTarget>
    const err = await runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets } }).catch((e) => e)
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect(err.argument).toBe('include')
    expect(err.message).toMatch(/^Target "x": include must be a list/)
    expect(existsSync(join(tmp, 'generated'))).toBe(false)
  })

  it('runGenerate refuses a bad include even where a fresh cache would skip the target', async () => {
    await writeOneFile(join(tmp, 'metadata/x.xml'), MIN_EDMX)
    await runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets: { x: { connection } } } })
    const targets = { x: { connection, include: [''] } } as unknown as Record<string, CodegenTarget>
    await expect(runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'include',
    })
  })

  it('runFetch checks every target as loadConfig does — include: true before any download', async () => {
    const targets = { x: { connection, include: true } } as unknown as Record<string, CodegenTarget>
    await expect(runFetch({ cwd: tmp, config: { targets } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'include',
      message: expect.stringMatching(/^Target "x": /),
    })
  })

  it('runGenerate refuses a target that is no object, naming it', async () => {
    const targets = { trade: null } as unknown as Record<string, CodegenTarget>
    await expect(runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      message: 'Target "trade" must declare a "connection"',
    })
  })

  it('runGenerate refuses a mistyped shape mode before generating anything', async () => {
    await writeOneFile(join(tmp, 'metadata/x.xml'), MIN_EDMX)
    const targets = {
      x: { connection: { ...connection, shape: { int64Mode: 'integer' } } },
    } as unknown as Record<string, CodegenTarget>
    await expect(runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets } })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'shape.int64Mode',
    })
    expect(existsSync(join(tmp, 'generated'))).toBe(false)
  })

  it('runGenerate takes a user of 1С with an empty password, as it always did', async () => {
    await writeOneFile(join(tmp, 'metadata/x.xml'), MIN_EDMX)
    const target = { connection: { ...connection, auth: { username: 'Admin', password: '' } } }
    await runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets: { x: target } } })
    expect(existsSync(join(tmp, 'generated/x/index.ts'))).toBe(true)
  })

  it('runGenerate keeps a connection behind a prototype getter when it normalizes a bare include', async () => {
    await writeOneFile(join(tmp, 'metadata/x.xml'), MIN_EDMX)
    class Target {
      include = 'Catalog_*'
      get connection() {
        return connection
      }
    }
    await runGenerate({
      cwd: tmp,
      cliVersion: '0.0.0-test',
      config: { targets: { x: new Target() as unknown as CodegenTarget } },
    })
    expect(existsSync(join(tmp, 'generated/x/catalogs/Валюты.ts'))).toBe(true)
  })

  it('runFetch / runGenerate refuse an empty map of targets, as loadConfig does', async () => {
    await expect(runFetch({ cwd: tmp, config: { targets: {} } })).rejects.toMatchObject({ argument: 'targets' })
    await expect(runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets: {} } })).rejects.toMatchObject({
      argument: 'targets',
    })
  })

  it('runFetch refuses a config-level fetchRetry before any download', async () => {
    await expect(
      runFetch({ cwd: tmp, config: { fetchRetry: true as never, targets: { x: { connection } } } }),
    ).rejects.toMatchObject({ name: 'InvalidArgumentError', argument: 'fetchRetry' })
  })

  it('a bad include on the second target stops the run before the first is generated', async () => {
    await writeOneFile(join(tmp, 'metadata/a.xml'), MIN_EDMX)
    const targets = { a: { connection }, b: { connection, include: true } } as unknown as Record<string, CodegenTarget>
    await expect(runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets } })).rejects.toMatchObject({
      argument: 'include',
    })
    expect(existsSync(join(tmp, 'generated'))).toBe(false)
  })

  it('runGenerate takes the two shape modes alone — no other key of shape reaches codegen', async () => {
    await writeOneFile(join(tmp, 'metadata/x.xml'), MIN_EDMX)
    const shape = { int64Mode: 'bigint', metadata: false, include: ['Nothing_*'] }
    const target = { connection: { ...connection, shape } } as unknown as CodegenTarget
    await runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets: { x: target } } })
    expect(existsSync(join(tmp, 'generated/x/catalogs/Валюты.ts'))).toBe(true)
  })

  it('runGenerate takes a bare glob as a list of one, without changing the config', async () => {
    await writeOneFile(join(tmp, 'metadata/x.xml'), MIN_EDMX)
    const target = { connection, include: 'Catalog_*' } as unknown as CodegenTarget
    await runGenerate({ cwd: tmp, cliVersion: '0.0.0-test', config: { targets: { x: target } } })
    expect(existsSync(join(tmp, 'generated/x/catalogs/Валюты.ts'))).toBe(true)
    expect(target.include).toBe('Catalog_*')
  })
})

describe('generate() / buildNameFilter — include from code', () => {
  it.each([[true], [{}], [[1]], [['Catalog_*', ' Document_*']], [['']]])('refuses include %j', (include) => {
    expect(caught(() => generate({ metadata: MIN_EDMX, include: include as unknown as string[] })).argument).toBe(
      'include',
    )
    expect(caught(() => buildNameFilter({ include: include as unknown as string[] })).argument).toBe('include')
  })

  it('takes a bare glob as that glob', () => {
    const f = buildNameFilter({ include: 'Catalog_*' as unknown as string[] })
    expect(f('Catalog_Валюты')).toBe(true)
    expect(f('Document_X')).toBe(false)
  })
})
