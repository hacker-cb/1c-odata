import { describe, expect, it } from 'vitest'
import { testClient, testIndex, withCommonSets } from '../fixtures/schema.js'

describe('test schema fixture', () => {
  it('builds sets, complex rows, navigations and functions', () => {
    const index = testIndex(
      withCommonSets({
        sets: {
          Document_Y: {
            properties: {
              Ref_Key: 'Edm.Guid',
              Товары: 'Collection(Document_Y_Товары_RowType)',
              Контрагент_Key: 'Edm.Guid',
            },
            navigation: { Контрагент: 'Catalog_X' },
          },
          AccumulationRegister_R: { Recorder: 'Edm.String' },
        },
        entities: { AccumulationRegister_R_Balance: { Сумма: 'Edm.Double' } },
        complex: { Document_Y_Товары_RowType: { LineNumber: 'Edm.Int64', Цена: 'Edm.Double' } },
        functions: { AccumulationRegister_R: { Balance: 'AccumulationRegister_R_Balance' } },
      }),
    )
    expect(index.entitySetToType.Document_Y).toBe('Document_Y')
    expect(index.schemas.Document_Y?.navigation).toEqual({ Контрагент: { type: 'Catalog_X' } })
    expect(index.schemas.Document_Y?.properties.Товары?.type).toBe(
      'Collection(StandardODATA.Document_Y_Товары_RowType)',
    )
    expect(index.functions).toEqual({ AccumulationRegister_R: { Balance: { type: 'AccumulationRegister_R_Balance' } } })
    expect(index.schemas.Catalog_X?.properties.Ref_Key).toEqual({ type: 'Edm.Guid', nullable: false })
    expect(testClient().metadataIndex.entitySetToType.Catalog_Валюты).toBe('Catalog_Валюты')
  })
})
