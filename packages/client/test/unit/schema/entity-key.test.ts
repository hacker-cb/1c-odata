// #375: an EntityType's `<Key>` in the index (`EntitySchema.key`) — built from the EDMX as it declares it, checked
// when a stored index is revived, and the key a `create()` reply names read by it.

import {
  BasicAuth,
  buildMetadataIndex,
  createClient,
  MetadataError,
  ODataV3Client,
  type ODataV3ClientOptions,
  OneCDateTime,
  parseMetadataIndex,
  SchemaMismatchError,
  SchemaSource,
} from '@1c-odata/client'
import { describe, expect, it, vi } from 'vitest'
import { INDEX_FORMAT_VERSION } from '../../../src/schema/fingerprint.js'
import { type SchemaSpec, testEdmx, testIndex } from '../../fixtures/schema.js'

const NS = 'StandardODATA'
const edmx = (body: string, sets: string) =>
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">' +
  '<edmx:DataServices xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" m:DataServiceVersion="3.0">' +
  `<Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="${NS}">${body}` +
  `<EntityContainer Name="${NS}" m:IsDefaultEntityContainer="true">${sets}</EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`

describe('buildMetadataIndex — EntitySchema.key (#375)', () => {
  it('writes each EntityType’s <Key> in its EDMX order; a ComplexType has none', () => {
    const index = buildMetadataIndex(
      edmx(
        '<EntityType Name="AccumulationRegister_R"><Key><PropertyRef Name="Recorder"/><PropertyRef Name="Recorder_Type"/></Key>' +
          '<Property Name="Recorder" Type="Edm.String" Nullable="false"/>' +
          `<Property Name="RecordSet" Type="Collection(${NS}.AccumulationRegister_R_RowType)" Nullable="false"/>` +
          '<Property Name="Recorder_Type" Type="Edm.String" Nullable="false"/></EntityType>' +
          '<EntityType Name="AccumulationRegister_R_RecordType"><Key><PropertyRef Name="Recorder"/><PropertyRef Name="LineNumber"/><PropertyRef Name="Recorder_Type"/></Key>' +
          '<Property Name="Recorder_Type" Type="Edm.String" Nullable="false"/><Property Name="LineNumber" Type="Edm.Int64" Nullable="false"/>' +
          '<Property Name="Recorder" Type="Edm.String" Nullable="false"/></EntityType>' +
          '<ComplexType Name="AccumulationRegister_R_RowType"><Property Name="LineNumber" Type="Edm.Int64" Nullable="false"/></ComplexType>',
        `<EntitySet Name="AccumulationRegister_R" EntityType="${NS}.AccumulationRegister_R"/>`,
      ),
    )
    expect(index.schemas.AccumulationRegister_R?.key).toEqual(['Recorder', 'Recorder_Type'])
    expect(index.schemas.AccumulationRegister_R_RecordType?.key).toEqual(['Recorder', 'LineNumber', 'Recorder_Type'])
    expect(index.schemas.AccumulationRegister_R_RowType).not.toHaveProperty('key')
  })

  it('an EntityType with no <Key> gets none', () => {
    const index = buildMetadataIndex(
      edmx('<EntityType Name="T"><Property Name="A" Type="Edm.String" Nullable="true"/></EntityType>', ''),
    )
    expect(index.schemas.T).not.toHaveProperty('key')
  })

  it('leaves out a key naming a property the schema does not hold, a dangling one dropped among them, or one twice', () => {
    const index = buildMetadataIndex(
      edmx(
        '<EntityType Name="Missing"><Key><PropertyRef Name="Ref_Key"/><PropertyRef Name="Нет"/></Key>' +
          '<Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/></EntityType>' +
          '<EntityType Name="Dangling"><Key><PropertyRef Name="Вид"/></Key>' +
          '<Property Name="Вид" Type="Other.Type" Nullable="false"/><Property Name="A" Type="Edm.String" Nullable="true"/></EntityType>' +
          '<EntityType Name="Twice"><Key><PropertyRef Name="A"/><PropertyRef Name="A"/></Key>' +
          '<Property Name="A" Type="Edm.String" Nullable="false"/></EntityType>',
        '',
      ),
    )
    expect(index.schemas.Missing).not.toHaveProperty('key')
    expect(index.schemas.Dangling).not.toHaveProperty('key')
    expect(index.schemas.Dangling?.properties).not.toHaveProperty('Вид')
    expect(index.schemas.Twice).not.toHaveProperty('key')
    // What the builder writes, a revived copy accepts.
    expect(() => parseMetadataIndex(JSON.parse(JSON.stringify(index)))).not.toThrow()
  })

  it('the index format is version 4: a stored index of 3 is another fingerprint, a miss', () => {
    expect(INDEX_FORMAT_VERSION).toBe(4)
  })
})

describe('parseMetadataIndex — a schema’s key (#375)', () => {
  const index = (key: unknown) => ({
    schemaNamespace: NS,
    schemas: {
      Catalog_X: {
        properties: { Ref_Key: { type: 'Edm.Guid', nullable: false }, Code: { type: 'Edm.String', nullable: true } },
        key,
      },
    },
    entitySetToType: { Catalog_X: 'Catalog_X' },
  })

  it('accepts a key of the schema’s own properties', () => {
    expect(parseMetadataIndex(index(['Ref_Key'])).schemas.Catalog_X?.key).toEqual(['Ref_Key'])
    expect(parseMetadataIndex(index(['Code', 'Ref_Key'])).schemas.Catalog_X?.key).toEqual(['Code', 'Ref_Key'])
  })

  it.each([
    ['not an array', 'Ref_Key', /\$\.schemas\.Catalog_X\.key: expected array, got string/],
    ['empty', [], /\.key: expected non-empty array/],
    ['a name not a string', [1], /\.key\[0\]: expected string, got number/],
    ['a name twice', ['Ref_Key', 'Ref_Key'], /\.key\[1\]: "Ref_Key" is named twice/],
    ['a field not of the schema', ['Нет'], /\.key\[0\]: key field "Нет" is not a property of the schema/],
    ['an inherited name', ['constructor'], /key field "constructor" is not a property/],
  ])('refuses a key %s with MetadataError', (_, key, message) => {
    let e: unknown
    try {
      parseMetadataIndex(JSON.parse(JSON.stringify(index(key))))
    } catch (err) {
      e = err
    }
    expect(e).toBeInstanceOf(MetadataError)
    expect((e as Error).message).toMatch(message)
  })
})

describe('create(): the entityKey of an unread reply is read by the schema’s key (#375)', () => {
  const G = '1b949f04-b71e-11ec-abb9-00155df1a804'
  const D = '9a1f3c2e-0d4b-11ef-8c3a-00155d000001'

  /** A client on `sets` whose every write is answered `reply` — carrying a field the schema lacks, so not read. */
  function clientAnswering(
    sets: NonNullable<SchemaSpec['sets']>,
    reply: unknown,
    more: Partial<ODataV3ClientOptions> = {},
  ): { client: ODataV3Client; urls: string[] } {
    const urls: string[] = []
    const fetch = vi.fn(async (url: string) => {
      urls.push(url)
      return new Response(typeof reply === 'string' ? reply : JSON.stringify(reply), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    })
    const client = new ODataV3Client({
      baseUrl: 'http://example.test/odata',
      auth: BasicAuth({ username: 'u', password: 'pa55word' }),
      serverTimezone: 'Europe/Moscow',
      metadataIndex: testIndex({ sets }),
      fetch,
      ...more,
    })
    return { client, urls }
  }

  /** The error `p` rejects with — a test whose call resolves fails here, never passes on a missing key. */
  const fail = (p: Promise<unknown>): Promise<SchemaMismatchError> =>
    p.then(
      () => {
        throw new Error('expected the call to fail')
      },
      (e: unknown) => e as SchemaMismatchError,
    )

  it('a register’s record set: { Recorder, Recorder_Type }, the key it declares', async () => {
    const { client } = clientAnswering(
      {
        AccumulationRegister_R: {
          properties: { Recorder: 'Edm.String', Recorder_Type: 'Edm.String', Сумма: 'Edm.Double' },
          key: ['Recorder', 'Recorder_Type'],
        },
      },
      { Recorder: D, Recorder_Type: 'StandardODATA.Document_X', Сумма: 1, Нет: 1 },
    )
    const e = await fail(client.entity('AccumulationRegister_R').create({ Recorder: D }))
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.written).toBe(true)
    expect(e.entityKey).toEqual({ Recorder: D, Recorder_Type: 'StandardODATA.Document_X' })
    expect(e.message).toContain(`"Recorder":"${D}"`)
  })

  it('an independent information register: Period a OneCDateTime in the server zone, an Int64 dimension a number', async () => {
    const { client } = clientAnswering(
      {
        InformationRegister_Курсы: {
          properties: { Period: 'Edm.DateTime', Валюта_Key: 'Edm.Guid', Кратность: 'Edm.Int64', Курс: 'Edm.Double' },
          key: ['Period', 'Валюта_Key', 'Кратность'],
        },
      },
      { Period: '2026-01-01T00:00:00', Валюта_Key: G, Кратность: '10', Курс: 1, Нет: 1 },
    )
    const e = await fail(client.entity('InformationRegister_Курсы').create({ Курс: 1 }))
    expect(e.written).toBe(true)
    const key = e.entityKey as Record<string, unknown>
    expect(Object.keys(key)).toEqual(['Period', 'Валюта_Key', 'Кратность'])
    expect(OneCDateTime.isOneCDateTime(key.Period)).toBe(true)
    expect(String(key.Period)).toBe('2026-01-01T00:00:00')
    expect((key.Period as OneCDateTime).toDate().toISOString()).toBe('2025-12-31T21:00:00.000Z')
    expect(key.Валюта_Key).toBe(G)
    expect(key.Кратность).toBe(10)
  })

  it('the key read goes back into entity(set, key) as it came: the URL a get() sends', async () => {
    const reply = { Period: '2026-01-01T00:00:00', Валюта_Key: G, Кратность: '10', Курс: 1, Нет: 1 }
    const { client, urls } = clientAnswering(
      {
        InformationRegister_Курсы: {
          properties: { Period: 'Edm.DateTime', Валюта_Key: 'Edm.Guid', Кратность: 'Edm.Int64', Курс: 'Edm.Double' },
          key: ['Period', 'Валюта_Key', 'Кратность'],
        },
      },
      reply,
    )
    const e = await fail(client.entity('InformationRegister_Курсы').create({ Курс: 1 }))
    await client
      .entity('InformationRegister_Курсы', e.entityKey as never)
      .get()
      .catch(() => undefined)
    expect(decodeURIComponent(urls.at(-1) ?? '')).toContain(
      `InformationRegister_Курсы(Period=datetime'2026-01-01T00:00:00',Валюта_Key=guid'${G}',Кратность=10)`,
    )
  })

  it('a fractional key field is read as a number the text survives; one it does not, no key', async () => {
    const sets = {
      InformationRegister_Бонусы: {
        properties: { Номенклатура_Key: 'Edm.Guid', БонусПроцент: 'Edm.Double' },
        key: ['Номенклатура_Key', 'БонусПроцент'],
      },
    }
    const exact = clientAnswering(sets, `{"Номенклатура_Key":"${G}","БонусПроцент":1.5,"Нет":1}`).client
    expect((await fail(exact.entity('InformationRegister_Бонусы').create({}))).entityKey).toEqual({
      Номенклатура_Key: G,
      БонусПроцент: 1.5,
    })
    const lossy = clientAnswering(sets, `{"Номенклатура_Key":"${G}","БонусПроцент":12345678901234567.89,"Нет":1}`)
    expect((await fail(lossy.client.entity('InformationRegister_Бонусы').create({}))).entityKey).toBeUndefined()
  })

  it('an Int64 key field past a number’s range is a bigint under int64Mode bigint, no key under number', async () => {
    const sets = {
      InformationRegister_R: { properties: { Номер: 'Edm.Int64', Имя: 'Edm.String' }, key: ['Номер'] },
    }
    const reply = { Номер: '9007199254740993', Имя: 'a', Нет: 1 }
    const big = clientAnswering(sets, reply, { shape: { int64Mode: 'bigint' } }).client
    expect((await fail(big.entity('InformationRegister_R').create({}))).entityKey).toEqual({
      Номер: 9007199254740993n,
    })
    const plain = clientAnswering(sets, reply).client
    expect((await fail(plain.entity('InformationRegister_R').create({}))).entityKey).toBeUndefined()
  })

  it.each([
    ['a string for an Int16', '"12"'],
    ['a number past the Int16 range', '32768'],
    ['a fraction JSON reads as an integer', '1.0000000000000001'],
  ])('an integer key field of another kind — %s — names no key', async (_, text) => {
    const { client } = clientAnswering(
      { InformationRegister_R: { properties: { Код: 'Edm.Int16' }, key: ['Код'] } },
      `{"Код":${text},"Нет":1}`,
    )
    expect((await fail(client.entity('InformationRegister_R').create({}))).entityKey).toBeUndefined()
  })

  it('a key field named __proto__ is an own field of the key', async () => {
    const { client } = clientAnswering(
      {
        InformationRegister_R: {
          properties: { ['__proto__']: 'Edm.String', Имя: 'Edm.String' },
          key: ['__proto__', 'Имя'],
        },
      },
      '{"__proto__":"p","Имя":"a","Нет":1}',
    )
    const key = (await fail(client.entity('InformationRegister_R').create({}))).entityKey as Record<string, unknown>
    expect(Object.keys(key)).toEqual(['__proto__', 'Имя'])
    expect(Object.getOwnPropertyDescriptor(key, '__proto__')?.value).toBe('p')
  })

  it('an empty-date key field is ONEC_EMPTY_DATE, as a key writes it', async () => {
    const { client } = clientAnswering(
      { InformationRegister_R: { properties: { Period: 'Edm.DateTime', Имя: 'Edm.String' }, key: ['Period', 'Имя'] } },
      { Period: '0001-01-01T00:00:00', Имя: 'a', Нет: 1 },
    )
    expect((await fail(client.entity('InformationRegister_R').create({}))).entityKey).toEqual({
      Period: '0001-01-01T00:00:00',
      Имя: 'a',
    })
  })

  it('an enumeration key field is its member’s name', async () => {
    const edmx = testEdmx({
      sets: { InformationRegister_R: { properties: { Вид: 'ВидыЦен', Имя: 'Edm.String' }, key: ['Вид'] } },
    })
    const withEnum = edmx.replace(
      '<EntityType Name="InformationRegister_R">',
      '<EnumType Name="ВидыЦен" UnderlyingType="Edm.Int32"><Member Name="Оптовая"/></EnumType><EntityType Name="InformationRegister_R">',
    )
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ Вид: 'Оптовая', Имя: 'a', Нет: 1 }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const client = new ODataV3Client({
      baseUrl: 'http://example.test/odata',
      auth: BasicAuth({ username: 'u', password: 'pa55word' }),
      serverTimezone: 'Europe/Moscow',
      metadataIndex: buildMetadataIndex(withEnum),
      fetch,
    })
    expect((await fail(client.entity('InformationRegister_R').create({}))).entityKey).toEqual({ Вид: 'Оптовая' })
  })

  it('a key entity(set, key) would refuse — a decimal text past a number — is none', async () => {
    const { client } = clientAnswering(
      { InformationRegister_R: { properties: { Доля: 'Edm.Decimal' }, key: ['Доля'] } },
      { Доля: '1e309', Нет: 1 },
      { shape: { decimalMode: 'string' } },
    )
    expect((await fail(client.entity('InformationRegister_R').create({}))).entityKey).toBeUndefined()
  })

  it('patch()/put() keep the call’s own key whatever the credentials (#375 r-db7e5dba U6)', async () => {
    const { client } = clientAnswering(
      { InformationRegister_R: { properties: { pa55word: 'Edm.String', Имя: 'Edm.String' }, key: ['pa55word'] } },
      { pa55word: 'x', Имя: 'a', Нет: 1 },
    )
    const e = await fail(client.entity('InformationRegister_R', { pa55word: 'x' }).patch({ Имя: 'a' }))
    expect(e.written).toBe(true)
    expect(e.entityKey).toEqual({ pa55word: 'x' })
  })

  it('the key is read by the schema a refresh brought: a dimension added to the key is in it', async () => {
    let sets: NonNullable<SchemaSpec['sets']> = {
      InformationRegister_R: { properties: { Имя: 'Edm.String' }, key: ['Имя'] },
    }
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/$metadata')) {
        return new Response(testEdmx({ sets }), { headers: { 'content-type': 'application/xml' } })
      }
      return new Response(JSON.stringify({ Имя: 'a', Склад: 's', Нет: 1 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    })
    const conn = {
      baseUrl: 'http://example.test/odata',
      auth: { username: 'u', password: 'pa55word' },
      serverTimezone: 'Europe/Moscow',
    }
    const client = await createClient(conn, { schemaSource: new SchemaSource({ fetch, refreshWindow: 0 }), fetch })
    // The base gained a key dimension; `Нет` stays outside the schema after the refresh too.
    sets = { InformationRegister_R: { properties: { Имя: 'Edm.String', Склад: 'Edm.String' }, key: ['Имя', 'Склад'] } }
    const e = await fail(client.entity('InformationRegister_R').create({ Имя: 'a' }))
    expect(e).toBeInstanceOf(SchemaMismatchError)
    expect(e.entityKey).toEqual({ Имя: 'a', Склад: 's' })
  })

  it('a key quoting the credentials sent is not handed on (#364)', async () => {
    const { client } = clientAnswering(
      { InformationRegister_R: { properties: { Имя: 'Edm.String' }, key: ['Имя'] } },
      { Имя: 'pa55word', Нет: 1 },
    )
    const e = await fail(client.entity('InformationRegister_R').create({}))
    expect(e.written).toBe(true)
    expect(e.entityKey).toBeUndefined()
    expect(JSON.stringify(e)).not.toContain('pa55word')
    expect(e.message).not.toContain('pa55word')
  })

  it('a catalog: the Ref_Key GUID string, as before', async () => {
    const { client } = clientAnswering(
      { Catalog_X: { Ref_Key: 'Edm.Guid', Code: 'Edm.String' } },
      { Ref_Key: G, Нет: 1 },
    )
    expect((await fail(client.entity('Catalog_X').create({ Code: '1' }))).entityKey).toBe(G)
  })

  it.each([
    ['a key field missing from the reply', { Recorder: D, Нет: 1 }],
    ['a key field of another kind', { Recorder: D, Recorder_Type: 5, Нет: 1 }],
  ])('%s: no key — never one in part', async (_, reply) => {
    const { client } = clientAnswering(
      {
        AccumulationRegister_R: {
          properties: { Recorder: 'Edm.String', Recorder_Type: 'Edm.String' },
          key: ['Recorder', 'Recorder_Type'],
        },
      },
      reply,
    )
    const e = await fail(client.entity('AccumulationRegister_R').create({ Recorder: D }))
    expect(e.written).toBe(true)
    expect(e.entityKey).toBeUndefined()
  })

  it('a Ref_Key that is no key of the schema names no key: the key is the schema’s, not a field’s name', async () => {
    const { client } = clientAnswering(
      { InformationRegister_R: { properties: { Ref_Key: 'Edm.Guid', Имя: 'Edm.String' }, key: ['Имя'] } },
      { Ref_Key: G, Нет: 1 },
    )
    const e = await fail(client.entity('InformationRegister_R').create({ Имя: 'a' }))
    expect(e.entityKey).toBeUndefined()
  })

  it('a lone key not a GUID is an object of it', async () => {
    const { client } = clientAnswering(
      { InformationRegister_R: { properties: { Имя: 'Edm.String' }, key: ['Имя'] } },
      { Имя: 'a', Нет: 1 },
    )
    expect((await fail(client.entity('InformationRegister_R').create({ Имя: 'a' }))).entityKey).toEqual({ Имя: 'a' })
  })

  it('the test EDMX declares the key it is given', () => {
    expect(testEdmx({ sets: { S: { properties: { A: 'Edm.String' }, key: ['A'] } } })).toContain(
      '<Key><PropertyRef Name="A"/></Key>',
    )
  })
})
