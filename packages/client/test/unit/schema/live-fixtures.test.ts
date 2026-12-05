import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activeConnections } from '../../integration/schema/fixtures.js'

// #335: the metadata live suite parses its fixtures itself; the same contract as the client's activeFixtures.
describe('activeConnections', () => {
  beforeEach(() => vi.unstubAllEnvs())
  afterEach(() => vi.unstubAllEnvs())

  it('leaves an unset URL out, in CI too', () => {
    vi.stubEnv('CI', 'true')
    vi.stubEnv('ONEC_TRADE_V11_5_URL', 'http://u:p@h1.example/odata')
    vi.stubEnv('ONEC_BP_V3_0_URL', '')
    const out = activeConnections()
    expect(out.map((x) => x.id)).toEqual(['trade_v11.5'])
    expect(out[0]?.conn).toMatchObject({ baseUrl: 'http://h1.example/odata', auth: { username: 'u', password: 'p' } })
  })

  it('skips a URL that does not parse outside CI, with a warning', () => {
    vi.stubEnv('CI', '')
    vi.stubEnv('ONEC_TRADE_V11_5_URL', 'not a url')
    vi.stubEnv('ONEC_BP_V3_0_URL', '')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(activeConnections()).toEqual([])
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/^\[fetch-metadata\.live\] skipping fixture trade_v11\.5: /),
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('throws in CI for a set URL that does not parse, naming the variable and none of the URL', () => {
    vi.stubEnv('CI', 'true')
    vi.stubEnv('ONEC_TRADE_V11_5_URL', '')
    vi.stubEnv('ONEC_BP_V3_0_URL', 'http://leaked-host.example/no-credentials')
    expect(() => activeConnections()).toThrow(
      /^\[fetch-metadata\.live\] fixture bp_v3\.0: ONEC_BP_V3_0_URL is set but does not parse — /,
    )
    expect(() => activeConnections()).not.toThrow(/leaked/)
  })
})
