// #370: an accounting register's `Turnovers` row's correspondence — `BalancedAccount`, `<X>Balanced` — is a navigation to the target of the
// dimension it stands for (1С expands it so, checked live on БП 3.0 `Хозрасчетный/Turnovers`); a subconto type is
// none — the EDMX links no type to it — and its `$expand` is refused before the request, with a hint.

import { BasicAuth, buildMetadataIndex, ODataV3Client, UnknownSchemaNameError } from '@1c-odata/client'
import { describe, expect, it, vi } from 'vitest'
import { testEdmx } from '../../fixtures/schema.js'

const edmx = testEdmx({
  sets: {
    AccountingRegister_Х: {
      properties: { Recorder: 'Edm.String', Recorder_Type: 'Edm.String' },
    },
    AccountingRegister_Х_RecordType: {
      properties: {
        Recorder: 'Edm.String',
        AccountDr_Key: 'Edm.Guid',
        AccountCr_Key: 'Edm.Guid',
        ВалютаDr_Key: 'Edm.Guid',
        ВалютаCr_Key: 'Edm.Guid',
      },
      navigation: {
        AccountDr: 'ChartOfAccounts_Х',
        AccountCr: 'ChartOfAccounts_Х',
        ВалютаDr: 'Catalog_Валюты',
        ВалютаCr: 'Catalog_Валюты',
      },
    },
    ChartOfAccounts_Х: { Ref_Key: 'Edm.Guid', Code: 'Edm.String' },
    Catalog_Валюты: { Ref_Key: 'Edm.Guid', Code: 'Edm.String' },
    AccumulationRegister_Н: { properties: { Recorder: 'Edm.String', Recorder_Type: 'Edm.String' } },
    // A set whose `Type_Key` is its own data, no subconto.
    Catalog_Т: {
      properties: { Ref_Key: 'Edm.Guid', Type_Key: 'Edm.Guid', Владелец_Key: 'Edm.Guid' },
      navigation: { Владелец: 'Catalog_Валюты' },
    },
    AccumulationRegister_Н_RecordType: {
      properties: { Recorder: 'Edm.String', Валюта_Key: 'Edm.Guid' },
      navigation: { Валюта: 'Catalog_Валюты' },
    },
  },
  complex: {
    AccountingRegister_Х_Turnover: {
      Account_Key: 'Edm.Guid',
      BalancedAccount_Key: 'Edm.Guid',
      Валюта_Key: 'Edm.Guid',
      ВалютаBalanced_Key: 'Edm.Guid',
      ПодразделениеBalanced_Key: 'Edm.Guid',
      СтрокаBalanced_Key: 'Edm.String',
    },
    AccountingRegister_Х_ExtDimensions: { Type_Key: 'Edm.Guid', Value: 'Edm.String' },
    AccountingRegister_Х_Balance: { Account_Key: 'Edm.Guid', BalancedAccount_Key: 'Edm.Guid' },
    AccumulationRegister_Н_Turnover: { Валюта_Key: 'Edm.Guid', ВалютаBalanced_Key: 'Edm.Guid' },
    // A row with a `Type_Key` of its own data, not a subconto: the hint does not name it.
    AccumulationRegister_Н_Balance: { Валюта_Key: 'Edm.Guid', Вид: 'Edm.String' },
  },
  functions: {
    AccountingRegister_Х: {
      Turnovers: 'AccountingRegister_Х_Turnover',
      ExtDimensions: 'AccountingRegister_Х_ExtDimensions',
      Balance: 'AccountingRegister_Х_Balance',
    },
    AccumulationRegister_Н: {
      Turnovers: 'AccumulationRegister_Н_Turnover',
      Balance: 'AccumulationRegister_Н_Balance',
    },
  },
})

describe('virtual-table rows: the correspondence (#370)', () => {
  const index = buildMetadataIndex(edmx)

  it('gives BalancedAccount / <X>Balanced the target of Account / <X>, only where the dimension is a navigation', () => {
    expect(index.schemas.AccountingRegister_Х_Turnover?.navigation).toEqual({
      Account: { type: 'ChartOfAccounts_Х' },
      Валюта: { type: 'Catalog_Валюты' },
      BalancedAccount: { type: 'ChartOfAccounts_Х' },
      ВалютаBalanced: { type: 'Catalog_Валюты' },
    })
  })

  it("is an accounting register's Turnovers row's alone: no other row's <X>Balanced gets one", () => {
    expect(index.schemas.AccountingRegister_Х_Balance?.navigation).toEqual({ Account: { type: 'ChartOfAccounts_Х' } })
    expect(index.schemas.AccumulationRegister_Н_Turnover?.navigation).toEqual({ Валюта: { type: 'Catalog_Валюты' } })
  })

  const fetch = vi.fn()
  const client = new ODataV3Client({
    baseUrl: 'http://example.test/odata',
    auth: BasicAuth({ username: 'u', password: 'p' }),
    serverTimezone: 'Europe/Moscow',
    metadataIndex: index,
    fetch,
  })
  const refused = (run: () => Promise<unknown>) => run().catch((err: unknown) => err) as Promise<Error>

  it('derives no subconto type: Type is no navigation, and its $expand is refused with a hint', async () => {
    expect(index.schemas.AccountingRegister_Х_ExtDimensions?.navigation).toBeUndefined()
    const e = await refused(() => client.query('AccountingRegister_Х/ExtDimensions()').expand('Type').get())
    expect(e).toBeInstanceOf(UnknownSchemaNameError)
    expect(e.message).toMatch(/a subconto type is not expanded.*"Type_Key".*ChartOfCharacteristicTypes_\*/)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('refuses $expand=* on a row with a subconto type — 1С would expand it too — with the hint', async () => {
    const e = await refused(() => client.query('AccountingRegister_Х/ExtDimensions()').expand('*').get())
    expect(e).toBeInstanceOf(UnknownSchemaNameError)
    expect(e.message).toMatch(/"\*" expands the subconto type "Type" too.*"Type_Key"/)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('lets $expand=* through on a type that is no subconto row, a Type_Key of its own notwithstanding', async () => {
    const e = await refused(() => client.query('Catalog_Т').expand('*').get())
    expect(e).not.toBeInstanceOf(UnknownSchemaNameError)
    expect(fetch).toHaveBeenCalled()
    fetch.mockClear()
  })

  it('gives the hint only where the row has the subconto key', async () => {
    const e = await refused(() => client.query('AccumulationRegister_Н/Balance()').expand('Type').get())
    expect(e).toBeInstanceOf(UnknownSchemaNameError)
    expect(e.message).not.toMatch(/subconto/)
  })
})
