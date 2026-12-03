import { describe, expect, it } from 'vitest'
import { parseOptsFor } from '../../../src/parser.js'
import type { MetadataIndex } from '../../../src/validate.js'

describe('parseOptsFor', () => {
  const tz = 'Europe/Moscow'

  it('returns only serverTimezone when no metadataIndex', () => {
    expect(parseOptsFor({ serverTimezone: tz }, 'AnySet')).toEqual({ serverTimezone: tz })
  })

  it('types a virtual table by MetadataIndex.functions, and reads it schema-less without (#300)', () => {
    const idx: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      entitySetToType: { AccountingRegister_X: 'AccountingRegister_X' },
      schemas: { AccountingRegister_X: { properties: {} }, AccountingRegister_X_Balance: { properties: {} } },
      shape: {},
    }
    expect(parseOptsFor({ serverTimezone: tz, metadataIndex: idx }, 'AccountingRegister_X/Balance()')).toEqual({
      serverTimezone: tz,
      metadataIndex: idx,
      shape: {},
    })
    const withFunctions = {
      ...idx,
      functions: { AccountingRegister_X: { Balance: { type: 'AccountingRegister_X_Balance' } } },
    }
    expect(
      parseOptsFor({ serverTimezone: tz, metadataIndex: withFunctions }, 'AccountingRegister_X/Balance()'),
    ).toEqual({
      serverTimezone: tz,
      typeHint: 'AccountingRegister_X_Balance',
      metadataIndex: withFunctions,
      shape: {},
    })
  })

  it('includes typeHint when set is in entitySetToType', () => {
    const idx: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      entitySetToType: { Catalog_Items: 'Catalog_Items' },
      schemas: { Catalog_Items: { properties: {} } },
      shape: {},
    }
    expect(parseOptsFor({ serverTimezone: tz, metadataIndex: idx }, 'Catalog_Items')).toEqual({
      serverTimezone: tz,
      typeHint: 'Catalog_Items',
      metadataIndex: idx,
      shape: {},
    })
  })

  it('omits typeHint for a set whose type the index holds no schema for (#258)', () => {
    const idx: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      entitySetToType: { Catalog_Items: 'Catalog_Items' },
      schemas: {},
      shape: {},
    }
    expect(parseOptsFor({ serverTimezone: tz, metadataIndex: idx }, 'Catalog_Items')).toEqual({
      serverTimezone: tz,
      metadataIndex: idx,
      shape: {},
    })
  })

  it('omits typeHint when set is not in entitySetToType', () => {
    const idx: MetadataIndex = {
      schemaNamespace: 'StandardODATA',
      entitySetToType: {},
      schemas: {},
      shape: {},
    }
    expect(parseOptsFor({ serverTimezone: tz, metadataIndex: idx }, 'Catalog_Unknown')).toEqual({
      serverTimezone: tz,
      metadataIndex: idx,
      shape: {},
    })
  })
})
