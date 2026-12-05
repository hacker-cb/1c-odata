import { BasicAuth, ODataV3Client, ONEC_EMPTY_DATE, type UntypedEntity } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { testIndex } from '../fixtures/schema.js'

// End-to-end contract of "what the client guarantees WITHOUT a row type of the caller's own" (`UntypedEntity`):
// every value read and written by the type the schema declares — the client always has one (STABILITY.md "The
// schema is required", #367). Each case goes through the public client API against an MSW-stubbed server.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => server.resetHandlers())

const baseUrl = 'http://example.test/odata'
const auth = BasicAuth({ username: 'u', password: 'p' })

const metadataIndex = testIndex({
  sets: {
    Document_X: {
      Ref_Key: 'Edm.Guid',
      Date: 'Edm.DateTime',
      Cleared: 'Edm.DateTime',
      ДатаОплаты: 'Edm.DateTime',
      BigNum: 'Edm.Int64',
      Контрагент: 'Edm.String',
    },
    Catalog_Файлы: {
      Ref_Key: 'Edm.Guid',
      ФайлХранилище: 'Edm.Stream',
      ФайлХранилище_Base64Data: 'Edm.Binary',
      ФайлХранилище_Type: 'Edm.String',
    },
    Catalog_Валюты: { Ref_Key: 'Edm.Guid', X: 'Edm.Int16' },
    AccumulationRegister_Остатки: { Recorder: 'Edm.String' },
  },
  entities: { AccumulationRegister_Остатки_Balance: { Товар_Key: 'Edm.Guid', КоличествоBalance: 'Edm.Double' } },
  functions: {
    AccumulationRegister_Остатки: { Balance: 'AccumulationRegister_Остатки_Balance' },
    Catalog_Валюты: { SomeReadFi: 'Catalog_Валюты' },
  },
})

function makeClient(shape?: { dateMode?: 'date' | 'string'; int64Mode?: 'number' | 'bigint' | 'string' }) {
  return new ODataV3Client({
    baseUrl,
    auth,
    serverTimezone: 'Europe/Moscow',
    metadataIndex,
    ...(shape !== undefined ? { shape } : {}),
  })
}

describe('READ contract without a row type of your own', () => {
  it('Edm.DateTime parses to Date via serverTimezone; sentinel → null; Edm.Int64 per int64Mode', async () => {
    server.use(
      http.get(`${baseUrl}/Document_X`, () =>
        HttpResponse.json({
          'odata.metadata': 'meta',
          'odata.count': '2',
          value: [{ Ref_Key: 'a', Date: '2025-03-15T15:00:00', Cleared: '0001-01-01T00:00:00', BigNum: '42' }],
        }),
      ),
    )
    const { value, count } = await makeClient().query<UntypedEntity>('Document_X').withCount().get()
    const row = value[0]
    // naive wall-clock 15:00 Moscow = 12:00 UTC
    expect(row?.Date).toBeInstanceOf(Date)
    expect((row!.Date as Date).toISOString()).toBe('2025-03-15T12:00:00.000Z')
    expect(row?.Cleared).toBeNull()
    // Edm.Int64 by the schema — a number by DEFAULT_SHAPE.
    expect(row?.BigNum).toBe(42)
    // odata.count (string on the wire) → number.
    expect(count).toBe(2)
  })

  it('dateMode string leaves DateTime wire strings untouched (sentinel included)', async () => {
    server.use(
      http.get(`${baseUrl}/Document_X`, () =>
        HttpResponse.json({
          'odata.metadata': 'meta',
          value: [{ Ref_Key: 'a', Date: '2025-03-15T15:00:00', Cleared: '0001-01-01T00:00:00' }],
        }),
      ),
    )
    const { value } = await makeClient({ dateMode: 'string' }).query('Document_X').get()
    expect(value[0]?.Date).toBe('2025-03-15T15:00:00')
    expect(value[0]?.Cleared).toBe(ONEC_EMPTY_DATE)
  })

  it('ValueStorage triples group by the schema', async () => {
    // Cyrillic entity-set names arrive percent-encoded — match via RegExp
    // (same convention as transport-write.test.ts for parenthesised URLs).
    server.use(
      http.get(/Catalog_/, () =>
        HttpResponse.json({
          'odata.metadata': 'meta',
          value: [{ Ref_Key: 'a', ФайлХранилище_Base64Data: 'AAEC', ФайлХранилище_Type: 'image/png' }],
        }),
      ),
    )
    const { value } = await makeClient().query('Catalog_Файлы').get()
    expect(value[0]?.ФайлХранилище).toEqual({ contentType: 'image/png', base64Data: 'AAEC' })
    expect(value[0]).not.toHaveProperty('ФайлХранилище_Base64Data')
    expect(value[0]).not.toHaveProperty('ФайлХранилище_Type')
  })
})

describe('WRITE contract without a row type of your own', () => {
  it('create(): Date → naive ISO; null date → sentinel; other null stays; explicit sentinel passes; response parses', async () => {
    let capturedBody: unknown
    server.use(
      http.post(`${baseUrl}/Document_X`, async ({ request }) => {
        capturedBody = await request.json()
        return HttpResponse.json(
          { 'odata.metadata': 'meta', Ref_Key: 'new-guid', Date: '2025-03-15T15:00:00' },
          { status: 201 },
        )
      }),
    )
    const created = await makeClient()
      .entity<UntypedEntity>('Document_X')
      .create({
        Date: new Date('2025-03-15T12:00:00Z'),
        Cleared: null,
        Контрагент: null,
        ДатаОплаты: ONEC_EMPTY_DATE,
      })
    expect(capturedBody).toEqual({
      Date: '2025-03-15T15:00:00',
      Cleared: ONEC_EMPTY_DATE,
      Контрагент: null,
      ДатаОплаты: ONEC_EMPTY_DATE,
    })
    // The 201 response is parsed by the same schema.
    expect(created.Ref_Key).toBe('new-guid')
    expect(created.Date).toBeInstanceOf(Date)
  })
})

describe('register / functions smoke', () => {
  it('register().balance() builds the FI URL and parses the response array by the row type', async () => {
    // Cyrillic set name is percent-encoded in the URL — match the FI suffix.
    server.use(
      http.get(/AccumulationRegister_.*\/Balance\(/, () =>
        HttpResponse.json({ 'odata.metadata': 'meta', value: [{ Товар_Key: 'g', КоличествоBalance: 5 }] }),
      ),
    )
    const rows = await makeClient().register('AccumulationRegister_Остатки').balance({})
    expect(rows).toEqual([{ Товар_Key: 'g', КоличествоBalance: 5 }])
  })

  it('functions proxy: read FI without ref goes through GET and parses value', async () => {
    server.use(
      http.get(/Catalog_.*\/SomeReadFi\(\)/, () => HttpResponse.json({ 'odata.metadata': 'meta', value: [{ X: 1 }] })),
    )
    const result = await makeClient().functions.Catalog_Валюты?.SomeReadFi?.({})
    expect(result).toEqual([{ X: 1 }])
  })
})
