import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_METADATA_RETRY_POLICY, type Schema, SchemaSource } from '@1c-odata/client'
import { request, requestWithRetry } from '@1c-odata/client/internal'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { runAdd } from '../../src/commands/add.js'
import { loadConfig, saveConfig } from '../../src/config.js'
import {
  assertAddable,
  removeConnection,
  setConnectionLabel,
  updateConnectionCredentials,
  upsertConnection,
  verifyConnectivity,
  verifyReachability,
} from '../../src/connections.js'
import { SecretStore } from '../../src/secret-store.js'

// Isolate from the real OS keychain (best-effort keychain deletes on write/remove).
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

// One path touches the network: verifyReachability (verifyConnectivity's probe),
// which GETs the service root through the client transport `request` (or
// `requestWithRetry`, given a policy) — both stubbed in the client's /internal. verifyConnectivity's schema comes from a source
// these tests stub.
vi.mock('@1c-odata/client/internal', async (orig) => {
  const actual = await orig<typeof import('@1c-odata/client/internal')>()
  return {
    ...actual,
    request: vi
      .fn()
      .mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, body: '{"value":[]}', durationMs: 1 }),
    requestWithRetry: vi
      .fn()
      .mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, body: '{"value":[]}', durationMs: 1 }),
  }
})

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-conn-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// insecure: true keeps the password on the deterministic file backend.
const base = {
  baseUrl: 'http://host/odata/standard.odata',
  login: 'u',
  serverTimezone: 'Europe/Moscow',
  insecure: true,
} as const

const fileStore = () => new SecretStore({ dataDir: dir, insecure: true, warn: () => {} })

describe('upsertConnection', () => {
  it('saves the config and stores the password', async () => {
    const result = await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'pw' })
    expect(result).toEqual({ overwritten: false, passwordBackend: 'file' })
    expect(loadConfig(dir).connections.trade).toEqual({
      baseUrl: 'http://host/odata/standard.odata',
      login: 'u',
      serverTimezone: 'Europe/Moscow',
      passwordKey: 'target',
    })
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toEqual({
      password: 'pw',
      source: 'file',
    })
  })

  it('stores the password verbatim — never trims edge whitespace', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: '  s p a c e s  ' })
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toEqual({
      password: '  s p a c e s  ',
      source: 'file',
    })
  })

  it('saves config only when no password is given', async () => {
    const result = await upsertConnection({ ...base, dataDir: dir, name: 'trade' })
    expect(result.passwordBackend).toBeUndefined()
    expect(loadConfig(dir).connections.trade?.login).toBe('u')
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toBeNull()
  })

  it('trims surrounding whitespace from serverTimezone (so a valid zone is not rejected)', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', serverTimezone: '  Europe/Moscow  ' })
    expect(loadConfig(dir).connections.trade?.serverTimezone).toBe('Europe/Moscow')
  })

  // #320: the userinfo was stripped by rebuilding the URL, which dropped a fragment or an empty `?` — the same
  // root was refused without `u:p@` and saved with it.
  it.each([
    'http://host/odata/standard.odata#x',
    'http://u:p@host/odata/standard.odata#x',
    'http://u:p@host/odata/standard.odata?',
    'http://u:p@host/odata/standard.odata#',
    'ftp://u:p@host/odata/standard.odata',
  ])('refuses %s, credentials or not, and saves nothing', async (baseUrl) => {
    await expect(upsertConnection({ ...base, baseUrl, dataDir: dir, name: 'trade' })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      argument: 'baseUrl',
    })
    expect(loadConfig(dir).connections.trade).toBeUndefined()
  })

  it('trims whitespace at the ends of baseUrl, as it always has', async () => {
    await upsertConnection({ ...base, baseUrl: ' http://host/odata/standard.odata\n', dataDir: dir, name: 'trade' })
    expect(loadConfig(dir).connections.trade?.baseUrl).toBe('http://host/odata/standard.odata')
  })

  it('strips userinfo from baseUrl before saving', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', baseUrl: 'http://u:p@host/odata' })
    expect(loadConfig(dir).connections.trade?.baseUrl).toBe('http://host/odata')
  })

  it('refuses to overwrite an existing connection by default', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade' })
    await expect(upsertConnection({ ...base, dataDir: dir, name: 'trade' })).rejects.toThrow(/already exists/)
  })

  it('overwrites with overwrite: true', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', login: 'old' })
    const result = await upsertConnection({ ...base, dataDir: dir, name: 'trade', login: 'new', overwrite: true })
    expect(result.overwritten).toBe(true)
    expect(loadConfig(dir).connections.trade?.login).toBe('new')
  })

  it('stores a trimmed label, and skips a blank one', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', label: '  Торговля  ' })
    expect(loadConfig(dir).connections.trade?.label).toBe('Торговля')
    await upsertConnection({ ...base, dataDir: dir, name: 'blank', label: '   ' })
    expect(loadConfig(dir).connections.blank?.label).toBeUndefined()
  })

  it('preserves an existing label on an overwrite that does not supply one', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', label: 'Торговля' })
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', serverTimezone: 'UTC', overwrite: true })
    expect(loadConfig(dir).connections.trade?.label).toBe('Торговля')
  })

  it('replaces the label when an overwrite supplies a new one', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', label: 'Старый' })
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', label: 'Новый', overwrite: true })
    expect(loadConfig(dir).connections.trade?.label).toBe('Новый')
  })

  it('rejects an invalid (non-ASCII) connection name', async () => {
    await expect(upsertConnection({ ...base, dataDir: dir, name: 'Валюта' })).rejects.toThrow(/Invalid connection name/)
  })

  it('rejects a name colliding on the password env var with a DIFFERENT connection', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'tvip-trade', password: 'pw' })
    // 'tvip_trade' slugs to the same ONEC_TVIP_TRADE_PASSWORD as 'tvip-trade';
    // allowing it would let the new connection resolve the other's env password.
    await expect(upsertConnection({ ...base, dataDir: dir, name: 'tvip_trade' })).rejects.toThrow(/collides/)
    // Re-saving the SAME name is fine (not a cross-connection collision).
    await expect(
      upsertConnection({ ...base, dataDir: dir, name: 'tvip-trade', overwrite: true }),
    ).resolves.toBeDefined()
  })

  it('clears the stored password on a passwordless overwrite that changes the auth target', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'pw' })
    const r = await upsertConnection({
      ...base,
      dataDir: dir,
      name: 'trade',
      baseUrl: 'http://other/odata',
      overwrite: true,
    })
    expect(r.passwordCleared).toBe(true)
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toBeNull()
  })

  it('keeps the stored password on a passwordless overwrite that does not change the auth target', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'pw' })
    const r = await upsertConnection({ ...base, dataDir: dir, name: 'trade', serverTimezone: 'UTC', overwrite: true })
    expect(r.passwordCleared).toBeUndefined()
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toEqual({
      password: 'pw',
      source: 'file',
    })
  })
})

describe('an overwrite keeps the stored shape (#256)', () => {
  const shape = { int64Mode: 'string' } as const
  beforeEach(() => {
    // Neither `add` nor `add_connection` takes a shape: it is written into config.json by hand.
    saveConfig(dir, {
      connections: { trade: { baseUrl: base.baseUrl, login: 'u', serverTimezone: 'Europe/Moscow', shape } },
    })
  })

  it.each([
    ['a person', false],
    ['an agent', true],
  ])('by %s, keeping the target', async (_who, byAgent) => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', serverTimezone: 'UTC', overwrite: true, byAgent })
    expect(loadConfig(dir).connections.trade).toMatchObject({ serverTimezone: 'UTC', shape })
  })

  it('re-pointed by a person (the CLI add --force)', async () => {
    vi.stubEnv('ONEC_TRADE_PASSWORD', '') // a developer's own variable would refuse the re-point
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    onTestFinished(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
    })
    await runAdd({
      dataDir: dir,
      insecure: true,
      name: 'trade',
      url: 'http://other/odata/standard.odata',
      login: 'u',
      timezone: 'UTC',
      force: true,
    })
    expect(loadConfig(dir).connections.trade).toMatchObject({ baseUrl: 'http://other/odata/standard.odata', shape })
  })

  it('a shape given replaces it', async () => {
    const decimalMode = { decimalMode: 'string' } as const
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', overwrite: true, shape: decimalMode })
    expect(loadConfig(dir).connections.trade?.shape).toEqual(decimalMode)
  })
})

describe('removeConnection', () => {
  it('removes the config and the stored password', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'pw' })
    expect(await removeConnection({ dataDir: dir, name: 'trade', insecure: true })).toBe(true)
    expect(loadConfig(dir).connections.trade).toBeUndefined()
    // Read under the key the removed connection used: nothing left there, nor any credentials file.
    expect(await fileStore().stored('trade', { baseUrl: base.baseUrl, passwordKey: 'target' })).toBeNull()
    expect(existsSync(join(dir, 'credentials.json'))).toBe(false)
  })

  it('returns false for an unknown connection', async () => {
    expect(await removeConnection({ dataDir: dir, name: 'nope', insecure: true })).toBe(false)
  })
})

describe('assertAddable', () => {
  it('throws on a duplicate without overwrite, passes with overwrite or when absent', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade' })
    expect(() => assertAddable(dir, 'trade', false)).toThrow(/already exists/)
    expect(() => assertAddable(dir, 'trade', true)).not.toThrow()
    expect(() => assertAddable(dir, 'fresh', false)).not.toThrow()
  })

  it('rejects an invalid name before any existence check', () => {
    expect(() => assertAddable(dir, 'Валюта', false)).toThrow(/Invalid connection name/)
  })

  it('throws on a password-env-var collision before any verify (preflight)', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'tvip-trade', password: 'pw' })
    expect(() => assertAddable(dir, 'tvip_trade', false)).toThrow(/collides/)
  })
})

describe('setConnectionLabel', () => {
  it('sets a label, leaving other fields untouched', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'pw' })
    const result = await setConnectionLabel({ dataDir: dir, name: 'trade', label: '  Торговля  ' })
    expect(result).toEqual({ label: 'Торговля', cleared: false })
    expect(loadConfig(dir).connections.trade?.label).toBe('Торговля')
    // Credentials and the rest of the descriptor are preserved.
    expect(loadConfig(dir).connections.trade?.login).toBe('u')
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toEqual({
      password: 'pw',
      source: 'file',
    })
  })

  it('clears the label with a blank value (reverts to the name fallback)', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', label: 'Торговля' })
    const result = await setConnectionLabel({ dataDir: dir, name: 'trade', label: '   ' })
    expect(result).toEqual({ label: 'trade', cleared: true })
    expect(loadConfig(dir).connections.trade?.label).toBeUndefined()
  })

  it('throws for an unknown connection', async () => {
    await expect(setConnectionLabel({ dataDir: dir, name: 'nope', label: 'x' })).rejects.toThrow(/No connection named/)
  })
})

describe('updateConnectionCredentials', () => {
  // #345: Basic auth splits user:password at the first ':' — such a login would fail every call once saved.
  it('refuses a login with a ":" before saving anything', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'pw' })
    await expect(
      updateConnectionCredentials({
        expected: { baseUrl: base.baseUrl, login: 'u' },
        dataDir: dir,
        name: 'trade',
        login: 'dom:user',
        insecure: true,
      }),
    ).rejects.toMatchObject({ name: 'InvalidArgumentError', argument: 'login' })
    expect(loadConfig(dir).connections.trade?.login).toBe('u')
  })

  it('updates the login only, keeping the stored password', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'pw' })
    const result = await updateConnectionCredentials({
      expected: { baseUrl: base.baseUrl, login: 'u' },
      dataDir: dir,
      name: 'trade',
      login: 'newuser',
      insecure: true,
    })
    expect(result).toEqual({ loginUpdated: true, passwordUpdated: false })
    expect(loadConfig(dir).connections.trade?.login).toBe('newuser')
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toEqual({
      password: 'pw',
      source: 'file',
    })
  })

  it('updates the password only, keeping the login', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'old' })
    const result = await updateConnectionCredentials({
      expected: { baseUrl: base.baseUrl, login: 'u' },
      dataDir: dir,
      name: 'trade',
      password: 'new',
      insecure: true,
    })
    expect(result).toEqual({ loginUpdated: false, passwordUpdated: true, passwordBackend: 'file' })
    expect(loadConfig(dir).connections.trade?.login).toBe('u')
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toEqual({
      password: 'new',
      source: 'file',
    })
  })

  it('updates both together and preserves the label', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', password: 'old', label: 'Торговля' })
    const result = await updateConnectionCredentials({
      expected: { baseUrl: base.baseUrl, login: 'u' },
      dataDir: dir,
      name: 'trade',
      login: 'newuser',
      password: 'new',
      insecure: true,
    })
    expect(result).toEqual({ loginUpdated: true, passwordUpdated: true, passwordBackend: 'file' })
    const conn = loadConfig(dir).connections.trade
    expect(conn?.login).toBe('newuser')
    expect(conn?.label).toBe('Торговля')
    expect(await fileStore().read('trade', loadConfig(dir).connections['trade'])).toEqual({
      password: 'new',
      source: 'file',
    })
  })

  it('trims the login and reports loginUpdated false when it matches the current one', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade', login: 'u' })
    const result = await updateConnectionCredentials({
      expected: { baseUrl: base.baseUrl, login: 'u' },
      dataDir: dir,
      name: 'trade',
      login: '  u  ',
      insecure: true,
    })
    expect(result.loginUpdated).toBe(false)
    expect(loadConfig(dir).connections.trade?.login).toBe('u')
  })

  it('rejects an empty login / empty password / neither field', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'trade' })
    await expect(
      updateConnectionCredentials({
        expected: { baseUrl: base.baseUrl, login: 'u' },
        dataDir: dir,
        name: 'trade',
        login: '   ',
      }),
    ).rejects.toThrow(/login must not be empty/)
    await expect(
      updateConnectionCredentials({
        expected: { baseUrl: base.baseUrl, login: 'u' },
        dataDir: dir,
        name: 'trade',
        password: '',
      }),
    ).rejects.toThrow(/password must not be empty/)
    await expect(
      updateConnectionCredentials({ expected: { baseUrl: base.baseUrl, login: 'u' }, dataDir: dir, name: 'trade' }),
    ).rejects.toThrow(/Provide a new login/)
  })

  it('throws for an unknown connection', async () => {
    await expect(
      updateConnectionCredentials({
        expected: { baseUrl: base.baseUrl, login: 'u' },
        dataDir: dir,
        name: 'nope',
        password: 'x',
      }),
    ).rejects.toThrow(/No connection named/)
  })
})

describe('a write cancelled while it waits for the config lock writes nothing (#236)', () => {
  const conn = { baseUrl: 'http://h/odata', login: 'u', serverTimezone: 'Europe/Moscow', insecure: true }

  it('upsertConnection', async () => {
    const first = upsertConnection({ dataDir: dir, name: 'a', ...conn, password: 'pa' })
    const controller = new AbortController()
    const queued = upsertConnection({ dataDir: dir, name: 'b', ...conn, password: 'pb', signal: controller.signal })
    controller.abort()
    await first
    await expect(queued).rejects.toThrow()
    expect(loadConfig(dir).connections.b).toBeUndefined()
  })

  it('updateConnectionCredentials', async () => {
    await upsertConnection({ dataDir: dir, name: 'a', ...conn, password: 'pa' })
    const first = upsertConnection({ dataDir: dir, name: 'b', ...conn })
    const controller = new AbortController()
    const queued = updateConnectionCredentials({
      expected: { baseUrl: conn.baseUrl, login: 'u' },
      dataDir: dir,
      name: 'a',
      login: 'u2',
      signal: controller.signal,
    })
    controller.abort()
    await first
    await expect(queued).rejects.toThrow()
    expect(loadConfig(dir).connections.a?.login).toBe('u')
  })

  it('removeConnection', async () => {
    await upsertConnection({ dataDir: dir, name: 'a', ...conn, password: 'pa' })
    const first = upsertConnection({ dataDir: dir, name: 'b', ...conn })
    const controller = new AbortController()
    const queued = removeConnection({ dataDir: dir, name: 'a', insecure: true, signal: controller.signal })
    controller.abort()
    await first
    await expect(queued).rejects.toThrow()
    expect(loadConfig(dir).connections.a).toBeDefined()
    expect(await fileStore().read('a', loadConfig(dir).connections['a'])).toEqual({ password: 'pa', source: 'file' })
  })

  it('setConnectionLabel', async () => {
    await upsertConnection({ dataDir: dir, name: 'a', ...conn, label: 'old' })
    const first = upsertConnection({ dataDir: dir, name: 'b', ...conn })
    const controller = new AbortController()
    const queued = setConnectionLabel({ dataDir: dir, name: 'a', label: 'new', signal: controller.signal })
    controller.abort()
    await first
    await expect(queued).rejects.toThrow()
    expect(loadConfig(dir).connections.a?.label).toBe('old')
  })
})

describe('verifyConnectivity (#386)', () => {
  /** A source whose `get` is a spy that loads nothing. */
  function source() {
    const schemas = new SchemaSource()
    const get = vi.spyOn(schemas, 'get').mockResolvedValue({} as Schema)
    return { schemas, get }
  }

  it('probes the service root with the password, then gets the schema of the root and login from the source', async () => {
    vi.mocked(requestWithRetry).mockClear()
    const { schemas, get } = source()
    const controller = new AbortController()
    const signal = controller.signal
    const fetch = vi.fn()
    await verifyConnectivity({
      baseUrl: 'http://user:secret@HOST/odata/',
      login: '  u  ',
      password: 'pw',
      schemas,
      fetch,
      signal,
    })
    expect(vi.mocked(requestWithRetry)).toHaveBeenCalledTimes(1)
    const [req, opts] = vi.mocked(requestWithRetry).mock.calls[0] ?? []
    expect(req?.url).toBe('http://host/odata/') // the root, not $metadata; userinfo stripped
    expect(req?.signal).toBe(signal)
    // The download's budget and retry of a passing 502 / 503; the caller's `fetch` for the probe too.
    expect(opts).toMatchObject({ timeout: 120_000, retry: DEFAULT_METADATA_RETRY_POLICY, fetch })
    expect(get).toHaveBeenCalledTimes(1)
    const [conn, getOpts] = get.mock.calls[0] ?? []
    // The key the stored connection's reads go by: the root as stored, the login trimmed.
    expect(conn?.baseUrl).toBe('http://host/odata')
    expect(conn?.auth).toEqual({ username: 'u', password: 'pw' })
    expect(getOpts?.signal).toBe(signal)
    // The download this call starts goes by the caller's fetch, ended by the call's signal too (#236).
    await getOpts?.fetch?.('http://host/odata/$metadata', { signal: new AbortController().signal })
    expect(fetch).toHaveBeenCalledTimes(1)
    const sent = fetch.mock.calls[0]?.[1] as RequestInit
    expect(sent.signal?.aborted).toBe(false)
    controller.abort()
    expect(sent.signal?.aborted).toBe(true)
  })

  it('a wrong password fails at the probe: no schema is loaded', async () => {
    vi.mocked(requestWithRetry).mockRejectedValueOnce(new Error('401 Unauthorized'))
    const { schemas, get } = source()
    await expect(
      verifyConnectivity({ baseUrl: 'http://host/odata', login: 'u', password: 'bad', schemas }),
    ).rejects.toThrow(/401/)
    expect(get).not.toHaveBeenCalled()
  })

  it('a failed load fails the check — $metadata that does not load or parse', async () => {
    const { schemas, get } = source()
    get.mockRejectedValueOnce(new Error('not an EDMX document'))
    await expect(
      verifyConnectivity({ baseUrl: 'http://host/odata', login: 'u', password: 'pw', schemas }),
    ).rejects.toThrow(/EDMX/)
  })
})

describe('verifyConnectivity through a SchemaLoader (the pool)', () => {
  it('loads by the loader, with the call signal, never by a source of its own', async () => {
    const loadSchema = vi.fn().mockResolvedValue(undefined)
    const signal = new AbortController().signal
    await verifyConnectivity({
      baseUrl: 'http://host/odata',
      login: 'u',
      password: 'pw',
      schemas: { loadSchema },
      signal,
    })
    expect(loadSchema).toHaveBeenCalledTimes(1)
    expect(loadSchema.mock.calls[0]?.[0]).toMatchObject({
      baseUrl: 'http://host/odata',
      auth: { username: 'u', password: 'pw' },
    })
    expect(loadSchema.mock.calls[0]?.[1]).toBe(signal)
  })
})

describe('verifyReachability', () => {
  it('GETs the OData service ROOT with basic auth (not $metadata)', async () => {
    vi.mocked(request).mockClear()
    await verifyReachability({ baseUrl: 'http://user:secret@host/odata/', login: '  u  ', password: 'pw' })
    expect(vi.mocked(request)).toHaveBeenCalledTimes(1)
    const [req] = vi.mocked(request).mock.calls[0] ?? []
    expect(req?.method).toBe('GET')
    expect(req?.url).toBe('http://host/odata/') // root + trailing slash, userinfo stripped
    expect(req?.url).not.toContain('$metadata') // light probe — never downloads the schema
    expect(String(req?.headers?.Authorization)).toMatch(/^Basic /)
  })

  it('propagates a non-2xx (auth/network) failure', async () => {
    vi.mocked(request).mockRejectedValueOnce(new Error('401 Unauthorized'))
    await expect(verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'bad' })).rejects.toThrow(
      /401/,
    )
  })

  it('rejects a 2xx HTML response (sign-in portal / wrong URL) instead of reporting healthy', async () => {
    vi.mocked(request).mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<!doctype html><html><body>Please sign in</body></html>',
      durationMs: 1,
    })
    await expect(verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' })).rejects.toThrow(
      /OData document/,
    )
  })

  it('accepts 1С’s JSON service document and a verbose one', async () => {
    for (const body of [
      '{"odata.metadata":"http://host/odata","value":[{"name":"Catalog_Валюты","url":"Catalog_Валюты"}]}',
      '{"d":{"EntitySets":["Catalog_Валюты"]}}',
    ]) {
      vi.mocked(request).mockResolvedValueOnce({ status: 200, statusText: 'OK', headers: {}, body, durationMs: 1 })
      await expect(
        verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' }),
      ).resolves.toBeUndefined()
    }
  })

  it('rejects a 2xx JSON that is no service document — a gateway’s error or sign-in object (#386)', async () => {
    for (const body of ['{"error":"unauthorized"}', '{"value":[{"message":"Login required"}]}', '[]', '{}']) {
      vi.mocked(request).mockResolvedValueOnce({ status: 200, statusText: 'OK', headers: {}, body, durationMs: 1 })
      await expect(verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' })).rejects.toThrow(
        /OData document/,
      )
    }
  })

  it('rejects a 2xx non-JSON/non-XML body (proxy plain-text page) instead of reporting healthy', async () => {
    vi.mocked(request).mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/plain' },
      body: 'Service temporarily unavailable',
      durationMs: 1,
    })
    await expect(verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' })).rejects.toThrow(
      /OData document/,
    )
  })

  it('rejects a bare `<…>` HTML fragment that is not an OData service document', async () => {
    // A missing/misleading content-type + a body like `<body>…` must NOT pass just
    // because it starts with `<` — only an Atom <service> document is a valid XML root.
    vi.mocked(request).mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      headers: {},
      body: '<body>Welcome to the portal</body>',
      durationMs: 1,
    })
    await expect(verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' })).rejects.toThrow(
      /OData document/,
    )
  })

  it('accepts an Atom <service> document (behind an XML declaration)', async () => {
    vi.mocked(request).mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/atomsvc+xml' },
      body: '<?xml version="1.0" encoding="UTF-8"?><service xmlns="http://www.w3.org/2007/app"><workspace/></service>',
      durationMs: 1,
    })
    await expect(
      verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' }),
    ).resolves.toBeUndefined()
  })

  it('accepts a <service> document behind a long prolog/comment (head slice is not too short)', async () => {
    // A >256-byte leading comment would push <service> out of an over-tight slice.
    const longComment = `<!-- ${'x'.repeat(400)} -->`
    vi.mocked(request).mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      headers: {},
      body: `<?xml version="1.0"?>${longComment}<service xmlns="http://www.w3.org/2007/app"><workspace/></service>`,
      durationMs: 1,
    })
    await expect(
      verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' }),
    ).resolves.toBeUndefined()
  })

  it('reads many leading comments with no <service> in linear time — refused, the event loop not held', async () => {
    // Each comment stops at its own `-->`: a match running across several had to try every split of them —
    // 27 comments took the old pattern seconds (28: 4.5 s), few enough that a regression fails here, not hangs.
    vi.mocked(request).mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      headers: {},
      body: `${'<!---->'.repeat(27)}<body/>`,
      durationMs: 1,
    })
    const started = performance.now()
    await expect(verifyReachability({ baseUrl: 'http://host/odata/', login: 'u', password: 'pw' })).rejects.toThrow(
      /OData document/,
    )
    expect(performance.now() - started).toBeLessThan(250)
  })
})

describe('concurrent mutations', () => {
  it('serializes a parallel upsert + remove without losing the new connection', async () => {
    await upsertConnection({ ...base, dataDir: dir, name: 'a' })
    await Promise.all([
      upsertConnection({ ...base, dataDir: dir, name: 'b' }),
      removeConnection({ dataDir: dir, name: 'a', insecure: true }),
    ])
    const conns = loadConfig(dir).connections
    expect(conns.a).toBeUndefined()
    expect(conns.b).toBeDefined()
  })
})
