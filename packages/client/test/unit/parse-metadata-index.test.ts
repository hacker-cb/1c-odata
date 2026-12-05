import { describe, expect, it } from 'vitest'
import { MetadataError } from '../../src/errors.js'
import { parseMetadataIndex } from '../../src/parse-metadata-index.js'

// `JSON.stringify` → `JSON.parse` first: what a cache hands back.
const revive = (content: unknown): unknown => JSON.parse(JSON.stringify(content))

describe('parseMetadataIndex', () => {
  it('loads a valid minimal index', () => {
    const data = revive({
      schemaNamespace: 'StandardODATA',
      schemas: {},
      entitySetToType: {},
    })
    const idx = parseMetadataIndex(data)
    expect(idx.schemaNamespace).toBe('StandardODATA')
    expect(idx.schemas).toEqual({})
    expect(idx.entitySetToType).toEqual({})
  })

  it('loads an index with shape and enums', () => {
    const data = revive({
      schemaNamespace: 'StandardODATA',
      schemas: {
        Catalog_X: {
          properties: { Code: { type: 'Edm.String', nullable: true, maxLength: 25 } },
        },
      },
      entitySetToType: { Catalog_X: 'Catalog_X' },
      shape: { int64Mode: 'number', dateMode: 'date' },
      enums: {
        СтатусыВнутреннихЗаказов: {
          underlyingType: 'Edm.Int32',
          members: [{ name: 'Закрыт' }, { name: 'КВыполнению' }],
        },
      },
    })
    const idx = parseMetadataIndex(data)
    expect(idx.shape?.dateMode).toBe('date')
    expect(idx.enums?.СтатусыВнутреннихЗаказов?.members[0]?.name).toBe('Закрыт')
  })

  it('throws MetadataError with breadcrumb on missing schemaNamespace', () => {
    const data = revive({ schemas: {}, entitySetToType: {} })
    expect(() => parseMetadataIndex(data)).toThrow(/\$\.schemaNamespace/)
    expect(() => parseMetadataIndex(data, 'cache.json')).toThrow(/Invalid metadata at cache\.json /)
  })

  it('accepts partial shape (only int64Mode)', () => {
    const data = revive({
      schemaNamespace: 'X',
      schemas: {},
      entitySetToType: {},
      shape: { int64Mode: 'bigint' },
    })
    const idx = parseMetadataIndex(data)
    expect(idx.shape?.int64Mode).toBe('bigint')
    expect(idx.shape?.dateMode).toBeUndefined()
  })

  it('accepts empty shape {}', () => {
    const data = revive({
      schemaNamespace: 'X',
      schemas: {},
      entitySetToType: {},
      shape: {},
    })
    const idx = parseMetadataIndex(data)
    expect(idx.shape).toEqual({})
  })

  it('throws MetadataError on non-string property.type', () => {
    const data = revive({
      schemaNamespace: 'X',
      schemas: { E: { properties: { F: { type: 123, nullable: true } } } },
      entitySetToType: {},
    })
    expect(() => parseMetadataIndex(data)).toThrow(/properties\.F\.type/)
  })

  it('throws MetadataError on bad enum shape (members not array)', () => {
    const data = revive({
      schemaNamespace: 'X',
      schemas: {},
      entitySetToType: {},
      enums: { E: { underlyingType: 'Edm.Int32', members: 'not-array' } },
    })
    expect(() => parseMetadataIndex(data)).toThrow(/enums\.E\.members/)
  })

  describe('navigation (#283)', () => {
    const withNavigation = (navigation: unknown) =>
      revive({
        schemaNamespace: 'X',
        schemas: { E: { properties: {}, navigation }, T: { properties: {} } },
        entitySetToType: {},
      })

    it('loads an index whose schema records navigations, a target it lacks included', () => {
      const navigation = {
        Контрагент: { type: 'T' },
        Строки: { type: 'T', collection: true },
        Висячая: { type: 'Нет' },
      }
      const idx = parseMetadataIndex(withNavigation(navigation))
      expect(idx.schemas.E?.navigation).toEqual(navigation)
    })

    it.each([
      ['not an object', [], /schemas\.E\.navigation: expected object, got array/],
      ['an entry not an object', { N: 'T' }, /navigation\.N: expected object, got string/],
      ['a type not a string', { N: { type: 1 } }, /navigation\.N\.type: expected string, got number/],
      [
        'a collection other than true',
        { N: { type: 'T', collection: false } },
        /navigation\.N\.collection: expected true/,
      ],
    ])('throws MetadataError on navigation %s', (_, navigation, message) => {
      const data = withNavigation(navigation)
      expect(() => parseMetadataIndex(data)).toThrow(MetadataError)
      expect(() => parseMetadataIndex(data)).toThrow(message)
    })
  })
})
