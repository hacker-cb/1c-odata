import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { InvalidArgumentError } from '@1c-odata/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { rejection } from './_helpers.js'

let tmp: string

/** A whole RetryPolicy as config-file source — the shape of DEFAULT_METADATA_RETRY_POLICY. */
const POLICY = `{ maxRetries: 3, retryableStatuses: [502, 503], retryableMethods: ['GET'], initialDelayMs: 200, maxDelayMs: 5000, backoffMultiplier: 2, jitter: 'full' }`

const VALID_CONN = `{ baseUrl: 'http://example.test/odata', auth: { username: 'u', password: 'p' }, serverTimezone: 'Europe/Moscow' }`

beforeEach(() => {
  // Real path: c12 reports the file it loaded by its real path (`/private/var` on macOS).
  tmp = realpathSync(mkdtempSync(join(tmpdir(), '1c-odata-cli-')))
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

describe('loadConfig', () => {
  it('loads a valid 1c-odata.config.ts via c12', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `
import { defineCodegenConfig } from '@1c-odata/cli'
export default defineCodegenConfig({
  metadataDir: './metadata',
  generatedDir: './generated',
  targets: {
    x: { connection: ${VALID_CONN} },
  },
})
`,
    )
    const result = await loadConfig({ cwd: tmp })
    expect(result.config.targets.x?.connection.baseUrl).toBe('http://example.test/odata')
    expect(result.config.targets.x?.connection.auth.username).toBe('u')
    expect(result.config.targets.x?.connection.auth.password).toBe('p')
    expect(result.configFile).toContain('1c-odata.config')
    expect(result.cwd).toBe(tmp)
  })

  it('throws when no config file is found', async () => {
    await expect(loadConfig({ cwd: tmp })).rejects.toThrow(/config/i)
  })

  it('throws when targets is missing or empty', async () => {
    writeFileSync(join(tmp, '1c-odata.config.ts'), `export default { targets: {} }`)
    await expect(loadConfig({ cwd: tmp })).rejects.toThrow(/at least one target/i)
  })

  it('loads from explicit configFile path when provided', async () => {
    const customPath = join(tmp, 'custom.config.ts')
    writeFileSync(customPath, `export default { targets: { z: { connection: ${VALID_CONN} } } }`)
    const result = await loadConfig({ cwd: tmp, configFile: customPath })
    expect(result.config.targets.z?.connection.baseUrl).toBe('http://example.test/odata')
  })

  it('preserves explicit serverTimezone', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { x: { connection: { baseUrl: 'http://example.test/odata', auth: { username: 'u', password: 'p' }, serverTimezone: 'Asia/Vladivostok' } } } }`,
    )
    const result = await loadConfig({ cwd: tmp })
    expect(result.config.targets.x?.connection.serverTimezone).toBe('Asia/Vladivostok')
  })

  it('throws when serverTimezone is an invalid IANA name', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { x: { connection: { baseUrl: 'http://example.test/odata', auth: { username: 'u', password: 'p' }, serverTimezone: 'Not/A/Zone' } } } }`,
    )
    await expect(loadConfig({ cwd: tmp })).rejects.toThrow(/is not a valid IANA timezone/)
  })

  it('throws when baseUrl contains userinfo (defensive)', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { trade: { connection: { baseUrl: 'http://leak:secret@example/odata', auth: { username: 'u', password: 'p' }, serverTimezone: 'Europe/Moscow' } } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err.message).toMatch(/must NOT contain credentials/)
    // Error must NOT leak URL contents
    expect(err.message).not.toContain('leak')
    expect(err.message).not.toContain('secret')
  })

  it('throws when baseUrl is not a valid URL', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { x: { connection: { baseUrl: 'not a url', auth: { username: 'u', password: 'p' }, serverTimezone: 'Europe/Moscow' } } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err.message).toMatch(/is not a valid URL/)
    expect(err.message).not.toContain('not a url')
  })

  it('throws when auth.username is missing or empty', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { x: { connection: { baseUrl: 'http://example.test/odata', auth: { username: '', password: 'p' }, serverTimezone: 'Europe/Moscow' } } } }`,
    )
    await expect(loadConfig({ cwd: tmp })).rejects.toThrow(/auth\.username.*non-empty/)
  })

  it('throws when auth.password is missing or empty', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { x: { connection: { baseUrl: 'http://example.test/odata', auth: { username: 'u', password: '' }, serverTimezone: 'Europe/Moscow' } } } }`,
    )
    await expect(loadConfig({ cwd: tmp })).rejects.toThrow(/auth\.password.*non-empty/)
  })

  it('throws a clear error when a target has no connection', async () => {
    // The #1 migration mistake: writing the old flat shape under a target
    // instead of nesting it under `connection:`. The error must name `connection`.
    writeFileSync(join(tmp, '1c-odata.config.ts'), `export default { targets: { trade: { include: ['Catalog_*'] } } }`)
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect(err.message).toMatch(/Target "trade" must declare a "connection"/)
  })

  it('throws when auth object is missing entirely', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { x: { connection: { baseUrl: 'http://example.test/odata', serverTimezone: 'Europe/Moscow' } } } }`,
    )
    await expect(loadConfig({ cwd: tmp })).rejects.toThrow(/auth is required/)
  })

  it('re-throws validation failures as InvalidArgumentError (C-4 contract)', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { mybase: { connection: { baseUrl: 'http://example.test/odata', auth: { username: 'u', password: 'p' }, serverTimezone: 'FooBar/Baz' } } } }`,
    )
    const err = await loadConfig({ cwd: tmp }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(InvalidArgumentError)
    const iae = err as InvalidArgumentError
    expect(iae.message).toMatch(/Target "mybase":/)
    expect(iae.argument).toBe('serverTimezone')
    expect(iae.received).toBe('FooBar/Baz')
    expect(iae.cause).toBeInstanceOf(InvalidArgumentError)
  })

  it('rejects an invalid config-level fetchRetry, naming the field (#310)', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { fetchRetry: true, targets: { x: { connection: ${VALID_CONN} } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('fetchRetry')
  })

  it('rejects an invalid per-target fetchRetry, naming the target and the field (#310)', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { trade: { connection: ${VALID_CONN}, fetchRetry: { ...${POLICY}, maxRetries: Number.NaN } } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).message).toMatch(/Target "trade": fetchRetry\.maxRetries must be/)
    expect((err as InvalidArgumentError).argument).toBe('fetchRetry.maxRetries')
  })

  for (const [label, literal] of [
    ['a string', `'30s'`],
    ['null', 'null'],
    ['NaN', 'Number.NaN'],
    ['a negative number', '-1'],
    ['Infinity', 'Infinity'],
  ] as const) {
    // A top-level `null` in a config file is a key left unset — the layers merge as `defu` does (#321).
    if (label !== 'null') {
      it(`rejects ${label} as config-level fetchTimeout (#352)`, async () => {
        writeFileSync(
          join(tmp, '1c-odata.config.ts'),
          `export default { fetchTimeout: ${literal}, targets: { x: { connection: ${VALID_CONN} } } }`,
        )
        const err = await rejection(loadConfig({ cwd: tmp }))
        expect(err).toBeInstanceOf(InvalidArgumentError)
        expect((err as InvalidArgumentError).argument).toBe('fetchTimeout')
      })
    }

    it(`rejects ${label} as per-target fetchTimeout, naming the target (#352)`, async () => {
      writeFileSync(
        join(tmp, '1c-odata.config.ts'),
        `export default { fetchTimeout: 5000, targets: { trade: { connection: ${VALID_CONN}, fetchTimeout: ${literal} } } }`,
      )
      const err = await rejection(loadConfig({ cwd: tmp }))
      expect(err).toBeInstanceOf(InvalidArgumentError)
      expect((err as InvalidArgumentError).message).toMatch(/^Target "trade": fetchTimeout must be/)
      expect((err as InvalidArgumentError).argument).toBe('fetchTimeout')
    })
  }

  it('rejects a non-numeric fetchTimeout from a .1c-odatarc, where it arrives as a string (#352)', async () => {
    writeFileSync(
      join(tmp, '.1c-odatarc'),
      [
        'targets.x.connection.baseUrl=http://example.test/odata',
        'targets.x.connection.auth.username=u',
        'targets.x.connection.auth.password=p',
        'targets.x.connection.serverTimezone=Europe/Moscow',
        'fetchTimeout=30s',
        '',
      ].join('\n'),
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('fetchTimeout')
    expect((err as InvalidArgumentError).received).toBe('30s')
  })

  it('accepts fetchTimeout 0 and a positive number at both levels (#352)', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { fetchTimeout: 0, targets: { x: { connection: ${VALID_CONN}, fetchTimeout: 60_000 } } }`,
    )
    const { config } = await loadConfig({ cwd: tmp })
    expect(config.fetchTimeout).toBe(0)
    expect(config.targets.x?.fetchTimeout).toBe(60_000)
  })

  it('accepts fetchRetry: false and a policy (#310)', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { fetchRetry: false, targets: { x: { connection: ${VALID_CONN}, fetchRetry: { ...${POLICY}, maxRetries: 1 } } } }`,
    )
    const { config } = await loadConfig({ cwd: tmp })
    expect(config.fetchRetry).toBe(false)
    expect(config.targets.x?.fetchRetry).toMatchObject({ maxRetries: 1 })
  })

  it('auto-sources .env.local from cwd before evaluating config', async () => {
    // .env.local supplies the URL; config reads process.env at evaluation time.
    writeFileSync(join(tmp, '.env.local'), `ONEC_FROM_DOTENV_URL=http://envuser:envpass@example.test/odata\n`)
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `import { defineCodegenConfig } from '@1c-odata/cli'
import { parseConnectionUrl } from '@1c-odata/client'
const url = process.env.ONEC_FROM_DOTENV_URL
if (!url) throw new Error('Missing ONEC_FROM_DOTENV_URL')
export default defineCodegenConfig({
  targets: { trade: { connection: { ...parseConnectionUrl(url), serverTimezone: 'Europe/Moscow' } } },
})
`,
    )
    delete process.env.ONEC_FROM_DOTENV_URL
    try {
      const result = await loadConfig({ cwd: tmp })
      expect(result.config.targets.trade?.connection.baseUrl).toBe('http://example.test/odata')
      expect(result.config.targets.trade?.connection.auth.username).toBe('envuser')
      expect(result.config.targets.trade?.connection.auth.password).toBe('envpass')
    } finally {
      delete process.env.ONEC_FROM_DOTENV_URL
    }
  })

  it('.env.local overrides .env when both are present', async () => {
    writeFileSync(join(tmp, '.env'), `ONEC_LAYERED_URL=http://base:base@example.test/odata\n`)
    writeFileSync(join(tmp, '.env.local'), `ONEC_LAYERED_URL=http://local:local@example.test/odata\n`)
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `import { defineCodegenConfig } from '@1c-odata/cli'
import { parseConnectionUrl } from '@1c-odata/client'
const url = process.env.ONEC_LAYERED_URL!
export default defineCodegenConfig({
  targets: { trade: { connection: { ...parseConnectionUrl(url), serverTimezone: 'Europe/Moscow' } } },
})
`,
    )
    delete process.env.ONEC_LAYERED_URL
    try {
      const result = await loadConfig({ cwd: tmp })
      expect(result.config.targets.trade?.connection.auth.username).toBe('local')
    } finally {
      delete process.env.ONEC_LAYERED_URL
    }
  })
})

describe('loadConfig — the config file, NODE_ENV from .env files, include (#334)', () => {
  const RC = [
    'targets.rc.connection.baseUrl=http://example.test/odata',
    'targets.rc.connection.auth.username=u',
    'targets.rc.connection.auth.password=p',
    'targets.rc.connection.serverTimezone=Europe/Moscow',
    '',
  ].join('\n')

  it('refuses an explicit configFile that does not exist, naming its path, though an rc file has targets', async () => {
    writeFileSync(join(tmp, '.1c-odatarc'), RC)
    const err = await rejection(loadConfig({ cwd: tmp, configFile: './typo.config.ts' }))
    expect(err.message).toBe(`Config file not found: ${join(tmp, 'typo.config.ts')}`)
  })

  it('refuses an explicit configFile that does not exist without an rc file too', async () => {
    const err = await rejection(loadConfig({ cwd: tmp, configFile: join(tmp, 'missing.ts') }))
    expect(err.message).toBe(`Config file not found: ${join(tmp, 'missing.ts')}`)
  })

  it('resolves an explicit configFile given without its extension, as c12 does', async () => {
    writeFileSync(join(tmp, 'custom.config.ts'), `export default { targets: { z: { connection: ${VALID_CONN} } } }`)
    const result = await loadConfig({ cwd: tmp, configFile: './custom.config' })
    expect(Object.keys(result.config.targets)).toEqual(['z'])
    expectSameFile(result.configFile, join(tmp, 'custom.config.ts'))
  })

  it('never takes a file of the same name under .config/ for an explicit configFile', async () => {
    mkdirSync(join(tmp, '.config'))
    writeFileSync(
      join(tmp, '.config', 'trade.ts'),
      `export default { targets: { old: { connection: ${VALID_CONN} } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp, configFile: './trade.ts' }))
    expect(err.message).toBe(`Config file not found: ${join(tmp, 'trade.ts')}`)
  })

  it('refuses a missing explicit configFile before loading what an rc file extends', async () => {
    writeFileSync(join(tmp, 'side-effect.config.ts'), `throw new Error('extended layer was loaded')`)
    writeFileSync(join(tmp, '.1c-odatarc'), `${RC}extends=./side-effect.config.ts\n`)
    const err = await rejection(loadConfig({ cwd: tmp, configFile: './typo.ts' }))
    expect(err.message).toBe(`Config file not found: ${join(tmp, 'typo.ts')}`)
  })

  it('names an explicit configFile that exists but has no extension c12 could load', async () => {
    writeFileSync(join(tmp, 'prod'), RC)
    const err = await rejection(loadConfig({ cwd: tmp, configFile: './prod' }))
    expect(err.message).toMatch(/^Config file .*prod has no extension — c12 loads \.js, /)
  })

  it('takes the file next to a directory of the same name', async () => {
    mkdirSync(join(tmp, 'custom.config'))
    writeFileSync(join(tmp, 'custom.config.ts'), `export default { targets: { f: { connection: ${VALID_CONN} } } }`)
    const result = await loadConfig({ cwd: tmp, configFile: './custom.config' })
    expect(Object.keys(result.config.targets)).toEqual(['f'])
  })

  it('an explicit configFile whose extends names a directory loads the file of the same name in it, once', async () => {
    mkdirSync(join(tmp, 'base'))
    writeFileSync(
      join(tmp, 'base', 'custom.config.ts'),
      `export default { targets: { base: { connection: ${VALID_CONN} } } }`,
    )
    writeFileSync(
      join(tmp, 'custom.config.ts'),
      `export default { extends: './base', targets: { main: { connection: ${VALID_CONN} } } }`,
    )
    const result = await loadConfig({ cwd: tmp, configFile: './custom.config.ts' })
    expect(Object.keys(result.config.targets).sort()).toEqual(['base', 'main'])
  })

  it('an absolute configFile whose extends names a directory loads the file of the same name in it, once', async () => {
    mkdirSync(join(tmp, 'base'))
    writeFileSync(
      join(tmp, 'base', 'custom.config.ts'),
      `export default { targets: { base: { connection: ${VALID_CONN} } } }`,
    )
    writeFileSync(
      join(tmp, 'custom.config.ts'),
      `export default { extends: './base', targets: { main: { connection: ${VALID_CONN} } } }`,
    )
    const result = await loadConfig({ cwd: tmp, configFile: join(tmp, 'custom.config.ts') })
    expect(Object.keys(result.config.targets).sort()).toEqual(['base', 'main'])
  })

  it('refuses an explicit directory, which c12 would not load', async () => {
    mkdirSync(join(tmp, 'sub'))
    writeFileSync(
      join(tmp, 'sub', '1c-odata.config.ts'),
      `export default { targets: { sub: { connection: ${VALID_CONN} } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp, configFile: './sub' }))
    expect(err.message).toBe(`Config file ${join(tmp, 'sub')} is a directory — name the config file in it`)
  })

  it('without an explicit configFile still takes the targets of an rc file alone', async () => {
    writeFileSync(join(tmp, '.1c-odatarc'), RC)
    const result = await loadConfig({ cwd: tmp })
    expect(result.config.targets.rc?.connection.baseUrl).toBe('http://example.test/odata')
    expect(result.configFile).toBe(join(tmp, '.1c-odatarc'))
  })

  it('names the rc file when it alone is there and declares no target', async () => {
    writeFileSync(join(tmp, '.1c-odatarc'), 'target.rc.connection.baseUrl=http://example.test/odata\n')
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err.message).toBe(`Config at ${join(tmp, '.1c-odatarc')} must declare at least one target`)
  })

  it('reads the directory once, as given relative to the process cwd', async () => {
    writeFileSync(join(tmp, '1c-odata.config.ts'), `export default { targets: { r: { connection: ${VALID_CONN} } } }`)
    const result = await loadConfig({ cwd: relative(process.cwd(), tmp) })
    expect(Object.keys(result.config.targets)).toEqual(['r'])
    expect(result.cwd).toBe(tmp)
  })

  it('with neither a config file nor targets says no config file was found', async () => {
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err.message).toBe(`No 1c-odata.config.{ts,js,mjs} found in ${tmp}`)
  })

  it('names the loaded file when it declares no target', async () => {
    writeFileSync(join(tmp, '1c-odata.config.ts'), `export default { targets: {} }`)
    const err = await rejection(loadConfig({ cwd: tmp }))
    const named = /^Config at (.+) must declare at least one target$/.exec(err.message)?.[1]
    expectSameFile(named, join(tmp, '1c-odata.config.ts'))
  })

  describe('NODE_ENV from .env files', () => {
    const LAYERED = `export default {
  targets: { x: { connection: ${VALID_CONN}, include: ['Catalog_A'] } },
  $production: { targets: { x: { include: ['Catalog_P'] } } },
  $env: { staging: { targets: { x: { include: ['Catalog_S'] } } }, qa: { targets: { x: { include: ['Catalog_Q'] } } } },
}`
    let saved: string | undefined
    beforeEach(() => {
      saved = process.env.NODE_ENV
      delete process.env.NODE_ENV
      writeFileSync(join(tmp, '1c-odata.config.ts'), LAYERED)
    })
    afterEach(() => {
      if (saved === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = saved
    })

    it('NODE_ENV=production in .env.local selects the $production layer', async () => {
      writeFileSync(join(tmp, '.env.local'), 'NODE_ENV=production\n')
      const { config } = await loadConfig({ cwd: tmp })
      expect(config.targets.x?.include).toEqual(['Catalog_P'])
    })

    it('.env.local over .env selects the $env.<name> layer', async () => {
      writeFileSync(join(tmp, '.env'), 'NODE_ENV=production\n')
      writeFileSync(join(tmp, '.env.local'), 'NODE_ENV=qa\n')
      const { config } = await loadConfig({ cwd: tmp })
      expect(config.targets.x?.include).toEqual(['Catalog_Q'])
    })

    it('a NODE_ENV already set in the process environment wins over .env.local', async () => {
      writeFileSync(join(tmp, '.env.local'), 'NODE_ENV=production\n')
      process.env.NODE_ENV = 'staging'
      const { config } = await loadConfig({ cwd: tmp })
      expect(config.targets.x?.include).toEqual(['Catalog_S'])
      expect(process.env.NODE_ENV).toBe('staging')
    })

    it('a NODE_ENV the caller sets between two calls wins over the one the first call loaded', async () => {
      writeFileSync(join(tmp, '.env.local'), 'NODE_ENV=production\n')
      expect((await loadConfig({ cwd: tmp })).config.targets.x?.include).toEqual(['Catalog_P'])
      process.env.NODE_ENV = 'staging'
      expect((await loadConfig({ cwd: tmp })).config.targets.x?.include).toEqual(['Catalog_S'])
      expect(process.env.NODE_ENV).toBe('staging')
    })

    it('two calls at once each see their own project’s .env', async () => {
      writeFileSync(join(tmp, '.env.local'), 'NODE_ENV=production\n')
      const other = realpathSync(mkdtempSync(join(tmpdir(), '1c-odata-cli-')))
      try {
        writeFileSync(join(other, '1c-odata.config.ts'), LAYERED)
        writeFileSync(join(other, '.env.local'), 'NODE_ENV=qa\n')
        const [a, b] = await Promise.all([loadConfig({ cwd: tmp }), loadConfig({ cwd: other })])
        expect(a.config.targets.x?.include).toEqual(['Catalog_P'])
        expect(b.config.targets.x?.include).toEqual(['Catalog_Q'])
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    })

    it('leaves no record in c12’s global dotenv registry', async () => {
      writeFileSync(join(tmp, '.env.local'), 'NODE_ENV=production\n')
      const before = globalThis.__c12_dotenv_vars__?.size ?? 0
      await loadConfig({ cwd: tmp })
      await loadConfig({ cwd: tmp })
      expect(globalThis.__c12_dotenv_vars__?.size ?? 0).toBe(before)
    })

    it('a second call for another project drops what the first loaded from its files', async () => {
      writeFileSync(join(tmp, '.env.local'), 'NODE_ENV=production\nONEC_FIRST_ONLY=1\n')
      expect((await loadConfig({ cwd: tmp })).config.targets.x?.include).toEqual(['Catalog_P'])
      const other = realpathSync(mkdtempSync(join(tmpdir(), '1c-odata-cli-')))
      try {
        writeFileSync(join(other, '1c-odata.config.ts'), LAYERED)
        expect((await loadConfig({ cwd: other })).config.targets.x?.include).toEqual(['Catalog_A'])
        expect(process.env.NODE_ENV).toBeUndefined()
        expect(process.env.ONEC_FIRST_ONLY).toBeUndefined()
      } finally {
        rmSync(other, { recursive: true, force: true })
      }
    })
  })

  it.each([
    ['true', true],
    ['an object', "{ 0: 'Catalog_*' }"],
  ])('refuses include given as %s, naming the target', async (_label, include) => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { trade: { connection: ${VALID_CONN}, include: ${include} } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('include')
    expect(err.message).toMatch(/^Target "trade": include must be a list/)
  })

  it.each([
    ['an empty string', `['Catalog_*', '']`, 1],
    ['a number', `[42]`, 0],
    ['whitespace at an end', `['Catalog_A', 'Catalog_* ']`, 1],
  ])('refuses an include holding %s, naming the entry', async (_label, include, index) => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { trade: { connection: ${VALID_CONN}, include: ${include} } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('include')
    expect(err.message).toBe(
      `Target "trade": include[${index}] must be a non-empty string with no whitespace at its ends — an entity-type name or a glob`,
    )
  })

  it('takes a single glob given as a bare string as a list of one, as the name filter always did', async () => {
    writeFileSync(join(tmp, '.1c-odatarc'), `${RC}targets.rc.include=Catalog_*\n`)
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { ts: { connection: ${VALID_CONN}, include: 'Document_*' } } }`,
    )
    const { config } = await loadConfig({ cwd: tmp })
    expect(config.targets.rc?.include).toEqual(['Catalog_*'])
    expect(config.targets.ts?.include).toEqual(['Document_*'])
  })

  it('refuses a bare-string include with whitespace at an end', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { t: { connection: ${VALID_CONN}, include: ' ' } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err.message).toBe(
      'Target "t": include must be a non-empty string with no whitespace at its ends — an entity-type name or a glob',
    )
  })

  it('takes include[]= from an rc file as a list', async () => {
    writeFileSync(join(tmp, '.1c-odatarc'), `${RC}targets.rc.include[]=Catalog_*\ntargets.rc.include[]=Document_*\n`)
    const { config } = await loadConfig({ cwd: tmp })
    expect(config.targets.rc?.include).toEqual(['Catalog_*', 'Document_*'])
  })

  it('refuses include: true from an rc file', async () => {
    writeFileSync(join(tmp, '.1c-odatarc'), `${RC}targets.rc.include=true\n`)
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect((err as InvalidArgumentError).argument).toBe('include')
  })

  it('accepts an empty include — no whitelist — and a list of globs', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { a: { connection: ${VALID_CONN}, include: [] }, b: { connection: ${VALID_CONN}, include: ['Catalog_*'] } } }`,
    )
    const { config } = await loadConfig({ cwd: tmp })
    expect(config.targets.a?.include).toEqual([])
    expect(config.targets.b?.include).toEqual(['Catalog_*'])
  })
})

describe('loadConfig — config layers replace arrays (#321)', () => {
  /** A base config with `include` and a `fetchRetry` list, and what `layer` sets over them. */
  const config = (layer: string) => `export default {
  fetchRetry: { ...${POLICY}, retryableStatuses: [503] },
  targets: { x: { connection: ${VALID_CONN}, include: ['Catalog_A', 'Catalog_B'] } },
  ${layer}
}`

  async function loadUnder(nodeEnv: string | undefined, source: string) {
    writeFileSync(join(tmp, '1c-odata.config.ts'), source)
    const saved = process.env.NODE_ENV
    if (nodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = nodeEnv
    try {
      return (await loadConfig({ cwd: tmp })).config
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = saved
    }
  }

  it('$production replaces include and fetchRetry.retryableStatuses, keeping the keys it does not set', async () => {
    // The override names the list alone: maxRetries and the rest come from the base policy below it.
    const c = await loadUnder(
      'production',
      config(`$production: { fetchRetry: { retryableStatuses: [502] }, targets: { x: { include: ['Catalog_C'] } } },`),
    )
    expect(c.fetchRetry).toMatchObject({ retryableStatuses: [502], maxRetries: 3, retryableMethods: ['GET'] })
    expect(c.targets.x?.include).toEqual(['Catalog_C'])
    // Objects still merge: the target keeps the connection the override does not set.
    expect(c.targets.x?.connection.baseUrl).toBe('http://example.test/odata')
  })

  it('an empty array in $env.<name> empties the list', async () => {
    const c = await loadUnder(
      'staging',
      config(
        `$env: { staging: { fetchRetry: { ...${POLICY}, retryableStatuses: [] }, targets: { x: { include: [] } } } },`,
      ),
    )
    expect(c.fetchRetry).toMatchObject({ retryableStatuses: [] })
    expect(c.targets.x?.include).toEqual([])
  })

  it('without the environment the base lists stand', async () => {
    const c = await loadUnder(undefined, config(`$production: { targets: { x: { include: ['Catalog_C'] } } },`))
    expect(c.targets.x?.include).toEqual(['Catalog_A', 'Catalog_B'])
    expect(c.fetchRetry).toMatchObject({ retryableStatuses: [503] })
  })

  it("a $production extends adds to the base config's, as c12 joins them, never drops it", async () => {
    writeFileSync(join(tmp, 'base.config.ts'), `export default { targets: { x: { connection: ${VALID_CONN} } } }`)
    writeFileSync(join(tmp, 'prod.config.ts'), `export default { fetchTimeout: 5000 }`)
    const c = await loadUnder(
      'production',
      `export default { extends: ['./base.config.ts'], $production: { extends: ['./prod.config.ts'] } }`,
    )
    expect(c.targets.x?.connection.baseUrl).toBe('http://example.test/odata')
    expect(c.fetchTimeout).toBe(5000)
  })

  it('keeps a target named constructor that a layer merges into the base targets', async () => {
    const c = await loadUnder(
      'production',
      config(`$production: { targets: { constructor: { connection: ${VALID_CONN} } } },`),
    )
    expect(Object.keys(c.targets).sort()).toEqual(['constructor', 'x'])
  })

  it('a single extends path over another replaces it, as under defu', async () => {
    writeFileSync(join(tmp, 'dev.config.ts'), `export default { targets: { dev: { connection: ${VALID_CONN} } } }`)
    writeFileSync(join(tmp, 'prod.config.ts'), `export default { targets: { prod: { connection: ${VALID_CONN} } } }`)
    const c = await loadUnder(
      'production',
      `export default { extends: './dev.config.ts', $production: { extends: './prod.config.ts' } }`,
    )
    expect(Object.keys(c.targets)).toEqual(['prod'])
  })

  it('a layer turning fetchRetry off between two policies leaves the upper one filled from the lowest, as under defu', async () => {
    writeFileSync(join(tmp, 'off.config.ts'), `export default { fetchRetry: false }`)
    writeFileSync(join(tmp, 'full.config.ts'), `export default { fetchRetry: ${POLICY} }`)
    const c = await loadUnder(
      undefined,
      `export default { extends: ['./off.config.ts', './full.config.ts'], fetchRetry: { retryableStatuses: [504] }, targets: { x: { connection: ${VALID_CONN} } } }`,
    )
    expect(c.fetchRetry).toMatchObject({ retryableStatuses: [504], maxRetries: 3 })
  })

  it('a config replaces the lists of the layer it extends', async () => {
    writeFileSync(
      join(tmp, 'base.config.ts'),
      `export default { fetchRetry: { ...${POLICY}, retryableStatuses: [503] }, targets: { x: { connection: ${VALID_CONN}, include: ['Catalog_A'] } } }`,
    )
    const c = await loadUnder(
      undefined,
      `export default { extends: ['./base.config.ts'], fetchRetry: { ...${POLICY}, retryableStatuses: [502] }, targets: { x: { include: ['Catalog_C'] } } }`,
    )
    expect(c.fetchRetry).toMatchObject({ retryableStatuses: [502] })
    expect(c.targets.x?.include).toEqual(['Catalog_C'])
    expect(c.targets.x?.connection.baseUrl).toBe('http://example.test/odata')
  })
})

/** Two paths of one file — compared by their real paths, which differ in form across platforms (`/private/var`, `RUNNER~1`). */
function expectSameFile(actual: string | undefined, expected: string): void {
  expect(actual).toBeDefined()
  expect(realpathSync.native(actual as string)).toBe(realpathSync.native(expected))
}

describe('loadConfig — target names and the targets map (#346)', () => {
  it('refuses a target name with a path in it, before any target is used', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { trade: { connection: ${VALID_CONN} }, 'archive/../trade': { connection: ${VALID_CONN} } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('targets')
    expect((err as InvalidArgumentError).received).toBe('archive/../trade')
    expect((err as Error).message).toMatch(/^Target name "archive\/\.\.\/trade" is not a file name/)
  })

  it('refuses names that differ only in case', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { Торговля: { connection: ${VALID_CONN} }, торговля: { connection: ${VALID_CONN} } } }`,
    )
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect((err as Error).message).toBe(
      'Target names "Торговля" and "торговля" differ only in case or Unicode form — on macOS and Windows they are one file',
    )
  })

  it('refuses targets given as an array (a JSON config’s [{ connection }])', async () => {
    writeFileSync(join(tmp, '1c-odata.config.json'), JSON.stringify({ targets: [{ connection: { baseUrl: 'x' } }] }))
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('targets')
    expect((err as Error).message).toMatch(/not an array/)
  })

  it.each(['[]', 'true'])('refuses targets: %s as no map, not as an empty one', async (targets) => {
    writeFileSync(join(tmp, '1c-odata.config.ts'), `export default { targets: ${targets} }`)
    const err = await rejection(loadConfig({ cwd: tmp }))
    expect(err).toBeInstanceOf(InvalidArgumentError)
    expect((err as InvalidArgumentError).argument).toBe('targets')
  })

  it('loads a frozen target whose include is already a list', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { t: Object.freeze({ connection: ${VALID_CONN}, include: Object.freeze(['Catalog_*']) }) } }`,
    )
    const { config } = await loadConfig({ cwd: tmp })
    expect(config.targets.t?.include).toEqual(['Catalog_*'])
  })

  it('loads a frozen target with a bare include, leaving it as given', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { t: Object.freeze({ connection: ${VALID_CONN}, include: 'Catalog_*' }) } }`,
    )
    const { config } = await loadConfig({ cwd: tmp })
    expect(config.targets.t?.include).toBe('Catalog_*')
  })

  it('takes Cyrillic names, digits, _ . - inside', async () => {
    writeFileSync(
      join(tmp, '1c-odata.config.ts'),
      `export default { targets: { 'trade_v11.5': { connection: ${VALID_CONN} }, 'бух-3': { connection: ${VALID_CONN} } } }`,
    )
    const { config } = await loadConfig({ cwd: tmp })
    expect(Object.keys(config.targets)).toEqual(['trade_v11.5', 'бух-3'])
  })
})
