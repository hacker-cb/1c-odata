import { BasicAuth, InvalidArgumentError, ODataV3Client } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { testIndex, withCommonSets } from '../fixtures/schema.js'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const baseUrl = 'http://example.test/odata'
const auth = BasicAuth({ username: 'u', password: 'p' })
const metadataIndex = testIndex(withCommonSets({}))

describe('V3EntitySetHandle.create', () => {
  it('POST to entity-set URL returns full entity with auto Ref_Key + DataVersion', async () => {
    let receivedBody: unknown
    server.use(
      // POST URL has no parens, so a string template is fine here.
      http.post(`${baseUrl}/Catalog_X`, async ({ request }) => {
        receivedBody = await request.json()
        return HttpResponse.json(
          {
            'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
            Ref_Key: '00000000-0000-0000-0000-0000000000a1',
            Code: 'A',
            DataVersion: 'v1',
          },
          { status: 201 },
        )
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const r = await c.entity<{ Ref_Key: string; Code: string; DataVersion: string }>('Catalog_X').create({ Code: 'A' })
    expect(receivedBody).toEqual({ Code: 'A' })
    expect(r.Ref_Key).toBe('00000000-0000-0000-0000-0000000000a1')
    expect(r.DataVersion).toBe('v1')
  })

  it('client.entity(set, key) still returns V3EntityHandle (regression check)', async () => {
    server.use(
      // NOTE: regex matcher — MSW's path-to-regexp interprets `(` in string
      // templates as parameter syntax, so a string template never matches a
      // URL containing parens (e.g. `Catalog_X(guid'...')`).
      http.get(/Catalog_X\(guid'00000000-0000-0000-0000-00000000000a'\)/, () =>
        HttpResponse.json({
          'odata.metadata': `${baseUrl}/$metadata#Catalog_X/@Element`,
          Ref_Key: '00000000-0000-0000-0000-0000000000a1',
          Code: 'B',
        }),
      ),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    const r = await c
      .entity<{ Ref_Key: string; Code: string }>('Catalog_X', '00000000-0000-0000-0000-00000000000a')
      .get()
    expect(r.Code).toBe('B')
  })
})

describe('ODataV3Client constructor — serverTimezone validation', () => {
  it('rejects an invalid IANA timezone (not just a missing one)', () => {
    expect(() => new ODataV3Client({ baseUrl, auth, serverTimezone: 'Mars/Phobos', metadataIndex })).toThrow(
      InvalidArgumentError,
    )
    try {
      new ODataV3Client({ baseUrl, auth, serverTimezone: 'Mars/Phobos', metadataIndex })
    } catch (e) {
      expect((e as InvalidArgumentError).argument).toBe('opts.serverTimezone')
      expect((e as Error).message).toMatch(/IANA/i)
    }
  })

  it('accepts a valid IANA timezone', () => {
    expect(() => new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })).not.toThrow()
  })
})

describe('V3EntitySetHandle.create — entity set as one path segment', () => {
  it.each(['..', '.', ''])('rejects the entity set %j before posting', async (set) => {
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await expect(c.entity(set).create({})).rejects.toThrow(InvalidArgumentError)
  })

  it('posts to the encoded set', async () => {
    let url = ''
    server.use(
      http.post(/\/odata\/.*/, ({ request }) => {
        url = request.url
        return HttpResponse.json({ Ref_Key: '00000000-0000-0000-0000-0000000000a1' }, { status: 201 })
      }),
    )
    const c = new ODataV3Client({ baseUrl, auth, serverTimezone: 'Europe/Moscow', metadataIndex })
    await c.entity('Catalog_Валюты').create({})
    expect(url).toBe(`${baseUrl}/${encodeURIComponent('Catalog_Валюты')}`)
  })
})
