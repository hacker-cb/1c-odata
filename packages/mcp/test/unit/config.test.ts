import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  assertValidConnectionName,
  configPath,
  connectionLabel,
  loadConfig,
  resolveDataDir,
  saveConfig,
} from '../../src/config.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-config-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// A fully absolute path on this platform: POSIX as written, on Windows rooted at
// `C:` — a bare `\x` is drive-relative there and rejected by resolveDataDir.
const abs = (posix: string): string => (process.platform === 'win32' ? `C:${posix.replaceAll('/', '\\')}` : posix)

describe('resolveDataDir', () => {
  it('prefers ONEC_MCP_DATA_DIR over any platform default', () => {
    expect(resolveDataDir({ ONEC_MCP_DATA_DIR: abs('/x/y'), XDG_CONFIG_HOME: '/other', APPDATA: 'C:\\other' })).toBe(
      abs('/x/y'),
    )
  })

  it('trims surrounding whitespace from ONEC_MCP_DATA_DIR', () => {
    expect(resolveDataDir({ ONEC_MCP_DATA_DIR: `  ${abs('/srv/onec')}  ` })).toBe(abs('/srv/onec'))
  })

  it('rejects a relative ONEC_MCP_DATA_DIR (would fork per-CWD and scatter secrets)', () => {
    expect(() => resolveDataDir({ ONEC_MCP_DATA_DIR: 'relative/dir' })).toThrow(/not absolute/)
  })

  it('lets the --data-dir override win over ONEC_MCP_DATA_DIR, trimmed', () => {
    expect(resolveDataDir({ ONEC_MCP_DATA_DIR: abs('/from/env') }, `  ${abs('/from/flag')}  `)).toBe(abs('/from/flag'))
  })

  it('falls back to ONEC_MCP_DATA_DIR when the --data-dir override is blank', () => {
    expect(resolveDataDir({ ONEC_MCP_DATA_DIR: abs('/from/env') }, '   ')).toBe(abs('/from/env'))
  })

  it('rejects a relative --data-dir override too (same guard as the env var)', () => {
    expect(() => resolveDataDir({}, 'relative/dir')).toThrow(/not absolute/)
  })

  it('ignores a blank override and falls back to a per-user dir named after the app', () => {
    expect(resolveDataDir({ ONEC_MCP_DATA_DIR: '   ' })).toContain('1c-odata')
    expect(resolveDataDir({})).toContain('1c-odata')
  })

  it('always resolves to an absolute path, independent of platform', () => {
    expect(isAbsolute(resolveDataDir({}))).toBe(true)
  })

  // The default is XDG-style and agent-independent: branches on the host OS.
  if (process.platform === 'win32') {
    it('uses %APPDATA%\\1c-odata on Windows (trimmed)', () => {
      expect(resolveDataDir({ APPDATA: 'C:\\Users\\me\\AppData\\Roaming' })).toBe(
        join('C:\\Users\\me\\AppData\\Roaming', '1c-odata'),
      )
      expect(resolveDataDir({ APPDATA: '  C:\\Users\\me\\AppData\\Roaming  ' })).toBe(
        join('C:\\Users\\me\\AppData\\Roaming', '1c-odata'),
      )
    })

    it('falls back to ~\\AppData\\Roaming when APPDATA is unset or blank', () => {
      const expected = join(homedir(), 'AppData', 'Roaming', '1c-odata')
      expect(resolveDataDir({})).toBe(expected)
      expect(resolveDataDir({ APPDATA: '   ' })).toBe(expected)
    })
  } else {
    it('honors an absolute $XDG_CONFIG_HOME on macOS/Linux (trimmed)', () => {
      expect(resolveDataDir({ XDG_CONFIG_HOME: '/custom/cfg' })).toBe('/custom/cfg/1c-odata')
      // Surrounding whitespace must not defeat the absolute check or pollute the join.
      expect(resolveDataDir({ XDG_CONFIG_HOME: '  /custom/cfg  ' })).toBe('/custom/cfg/1c-odata')
    })

    it('ignores a relative, empty or blank $XDG_CONFIG_HOME and uses ~/.config', () => {
      const expected = join(homedir(), '.config', '1c-odata')
      expect(resolveDataDir({ XDG_CONFIG_HOME: 'relative/path' })).toBe(expected)
      expect(resolveDataDir({ XDG_CONFIG_HOME: '' })).toBe(expected)
      expect(resolveDataDir({ XDG_CONFIG_HOME: '   ' })).toBe(expected)
      expect(resolveDataDir({})).toBe(expected)
    })
  }
})

describe('loadConfig / saveConfig', () => {
  it('returns an empty config when the file is absent', () => {
    expect(loadConfig(dir)).toEqual({ connections: {} })
  })

  it('round-trips connections', () => {
    const cfg = {
      connections: {
        trade: { baseUrl: 'http://h/odata/standard.odata', login: 'u', serverTimezone: 'Europe/Moscow' },
      },
    }
    saveConfig(dir, cfg)
    expect(loadConfig(dir)).toEqual(cfg)
  })

  it('writes config.json with 0600 permissions', () => {
    saveConfig(dir, { connections: {} })
    if (process.platform !== 'win32') {
      expect(statSync(configPath(dir)).mode & 0o777).toBe(0o600)
    }
  })

  it('normalizes structurally-invalid JSON to an empty config', () => {
    writeFileSync(configPath(dir), '{"connections": 42}')
    expect(loadConfig(dir)).toEqual({ connections: {} })
  })

  it('throws a clear error on syntactically malformed JSON', () => {
    writeFileSync(configPath(dir), '{ not json')
    expect(() => loadConfig(dir)).toThrow(/Malformed JSON/)
  })

  it('strips userinfo from a hand-edited baseUrl on load', () => {
    writeFileSync(
      configPath(dir),
      JSON.stringify({
        connections: { c: { baseUrl: 'http://u:p@host/odata', login: 'u', serverTimezone: 'Europe/Moscow' } },
      }),
    )
    expect(loadConfig(dir).connections.c?.baseUrl).toBe('http://host/odata')
  })

  it('refuses connections written as an array — its indexes are no names, and a save would drop them', () => {
    const written = JSON.stringify({
      connections: [{ baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow' }],
    })
    writeFileSync(configPath(dir), written)
    expect(() => loadConfig(dir)).toThrow(/"connections" of .*config\.json is an array; .*fix the file/)
    expect(readFileSync(configPath(dir), 'utf8')).toBe(written)
  })

  it('refuses a config.json that is an array at the top level', () => {
    writeFileSync(configPath(dir), JSON.stringify([{ baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'UTC' }]))
    expect(() => loadConfig(dir)).toThrow(/The top level of .*config\.json is an array/)
  })

  it('drops connections whose name key is invalid (non-ASCII / leading separator)', () => {
    writeFileSync(
      configPath(dir),
      JSON.stringify({
        connections: {
          good: { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow' },
          Валюты: { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow' },
          '-leading': { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow' },
        },
      }),
    )
    expect(Object.keys(loadConfig(dir).connections)).toEqual(['good'])
  })

  it('drops structurally-invalid connection entries on load', () => {
    writeFileSync(
      configPath(dir),
      JSON.stringify({
        connections: {
          good: { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow' },
          notObject: 'oops',
          missingFields: { baseUrl: 'http://h/odata' },
        },
      }),
    )
    expect(Object.keys(loadConfig(dir).connections)).toEqual(['good'])
  })

  it('round-trips a connection label', () => {
    const cfg = {
      connections: {
        trade: { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow', label: 'Торговля ТВИП' },
      },
    }
    saveConfig(dir, cfg)
    expect(loadConfig(dir).connections.trade?.label).toBe('Торговля ТВИП')
  })

  it('keeps a trimmed label and drops a blank or non-string one on load', () => {
    writeFileSync(
      configPath(dir),
      JSON.stringify({
        connections: {
          trimmed: { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow', label: '  Бухгалтерия  ' },
          blank: { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow', label: '   ' },
          nonString: { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow', label: 42 },
        },
      }),
    )
    const conns = loadConfig(dir).connections
    expect(conns.trimmed?.label).toBe('Бухгалтерия')
    expect(conns.blank?.label).toBeUndefined()
    expect(conns.nonString?.label).toBeUndefined()
  })

  it('trims a hand-written base URL on load, as every add trims the one it stores (#320)', () => {
    writeFileSync(
      configPath(dir),
      JSON.stringify({
        connections: {
          spaced: { baseUrl: ' http://h/odata/standard.odata\n', login: 'u', serverTimezone: 'Europe/Moscow' },
        },
      }),
    )
    expect(loadConfig(dir).connections.spaced?.baseUrl).toBe('http://h/odata/standard.odata')
  })

  it('keeps the fragment of a hand-written base URL whose userinfo it strips, for the root check to refuse (#320)', () => {
    writeFileSync(
      configPath(dir),
      JSON.stringify({
        connections: {
          hashed: { baseUrl: 'http://u:p@h/odata/standard.odata#x', login: 'u', serverTimezone: 'Europe/Moscow' },
        },
      }),
    )
    expect(loadConfig(dir).connections.hashed?.baseUrl).toBe('http://h/odata/standard.odata#x')
  })
})

describe('connectionLabel', () => {
  it('returns the stored label when set', () => {
    expect(connectionLabel('trade', { label: 'Торговля' })).toBe('Торговля')
  })

  it('falls back to the name when the label is absent or blank', () => {
    expect(connectionLabel('trade', {})).toBe('trade')
    expect(connectionLabel('trade', { label: '   ' })).toBe('trade')
  })
})

describe('assertValidConnectionName', () => {
  it('accepts ASCII names with letters, digits, hyphens and underscores', () => {
    expect(() => assertValidConnectionName('tvip-trade')).not.toThrow()
    expect(() => assertValidConnectionName('test_tvip_trade')).not.toThrow()
    expect(() => assertValidConnectionName('bp30')).not.toThrow()
  })

  it('rejects non-ASCII names, leading separators, and empty', () => {
    expect(() => assertValidConnectionName('Валюты')).toThrow(/Invalid connection name/)
    expect(() => assertValidConnectionName('-leading')).toThrow(/Invalid connection name/)
    expect(() => assertValidConnectionName('_leading')).toThrow(/Invalid connection name/)
    expect(() => assertValidConnectionName('')).toThrow(/Invalid connection name/)
  })
})
