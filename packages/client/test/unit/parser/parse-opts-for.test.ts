import { InvalidArgumentError } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { parseOptsFor } from '../../../src/parser.js'
import type { MetadataIndex } from '../../../src/validate.js'

describe('parseOptsFor', () => {
  const tz = 'Europe/Moscow'
  const idx: MetadataIndex = {
    schemaNamespace: 'StandardODATA',
    entitySetToType: { Catalog_Items: 'Catalog_Items', AccountingRegister_X: 'AccountingRegister_X' },
    schemas: {
      Catalog_Items: { properties: {} },
      AccountingRegister_X: { properties: {} },
      AccountingRegister_X_Balance: { properties: {} },
    },
    functions: { AccountingRegister_X: { Balance: { type: 'AccountingRegister_X_Balance' } } },
  }

  it('types a set by entitySetToType', () => {
    expect(parseOptsFor({ serverTimezone: tz, metadataIndex: idx }, 'Catalog_Items')).toEqual({
      serverTimezone: tz,
      typeHint: 'Catalog_Items',
      metadataIndex: idx,
    })
  })

  it('types a virtual table by MetadataIndex.functions (#300)', () => {
    expect(parseOptsFor({ serverTimezone: tz, metadataIndex: idx }, 'AccountingRegister_X/Balance()')).toEqual({
      serverTimezone: tz,
      typeHint: 'AccountingRegister_X_Balance',
      metadataIndex: idx,
    })
  })

  it("carries the client's shape — the index holds none (#367)", () => {
    expect(
      parseOptsFor({ serverTimezone: tz, metadataIndex: idx, shape: { int64Mode: 'bigint' } }, 'Catalog_Items'),
    ).toEqual({ serverTimezone: tz, typeHint: 'Catalog_Items', metadataIndex: idx, shape: { int64Mode: 'bigint' } })
  })

  it.each([
    ['a set the index does not list', 'Catalog_Unknown', idx],
    ['a virtual table the index does not record', 'AccountingRegister_X/Turnovers()', idx],
    [
      'a set whose type the index holds no schema for (#258)',
      'Catalog_Items',
      { ...idx, schemas: {} } satisfies MetadataIndex,
    ],
  ])('refuses %s with InvalidArgumentError — no read goes without a schema (#367)', (_, path, metadataIndex) => {
    expect(() => parseOptsFor({ serverTimezone: tz, metadataIndex }, path)).toThrow(InvalidArgumentError)
    expect(() => parseOptsFor({ serverTimezone: tz, metadataIndex }, path)).toThrow(/is not in the schema/)
  })
})
