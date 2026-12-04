import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MetadataError, parseEdmx } from '@1c-odata/metadata'
import { describe, expect, it } from 'vitest'
import { generate } from '../../../src/codegen/index.js'
import { assertIdentifierNames } from '../../../src/codegen/name-check.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = readFileSync(resolve(here, '../fixtures/10-register-row-navigation.xml'), 'utf8')
const snapshotsDir = resolve(here, '../../../../../snapshots')

// #338: codegen puts `$metadata` names into file paths and TS source as they are — one that is not a 1С identifier
// refuses the generation before anything is emitted.
describe('generate — $metadata names must be 1С identifiers', () => {
  it.each([
    [
      'an EntityType name walking out of the output directory',
      'Name="Catalog_Склады"',
      'Name="Catalog_../../../escape"',
    ],
    ['a quote in a property name', 'Name="Code" Type="Edm.String"', `Name="Code'] }; evil(); //" Type="Edm.String"`],
    ['a brace in a navigation name', 'NavigationProperty Name="Склад"', 'NavigationProperty Name="Склад}"'],
    ['a bad type reference', 'Type="Edm.Double"', 'Type="Edm.Double;x"'],
    ['a letter-like digit TS does not take', 'Name="Catalog_Склады"', 'Name="Catalog_Склады²"'],
    ['a prototype key', 'Name="Code" Type="Edm.String"', 'Name="__proto__" Type="Edm.String"'],
    [
      'a navigation target in another namespace',
      'Type="StandardODATA.Catalog_Склады" Multiplicity="0..1"',
      'Type="Other.Catalog_Склады" Multiplicity="0..1"',
    ],
    [
      'a collection where one type goes',
      'Type="StandardODATA.Catalog_Склады" Multiplicity="0..1"',
      'Type="Collection(StandardODATA.Catalog_Склады)" Multiplicity="0..1"',
    ],
  ])('refuses %s, naming it', (_what, from, to) => {
    const xml = fixture.replace(from, to)
    expect(xml).not.toBe(fixture)
    let error: unknown
    try {
      generate({ metadata: xml })
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(MetadataError)
    expect((error as Error).message).toMatch(/not 1С identifiers .* refusing to generate/)
  })

  it.each([['Catalog_index'], ['Catalog_Index']])(
    'refuses an entity whose file would be its folder index — %s',
    (entity) => {
      const xml = fixture.replaceAll('Catalog_Склады', entity)
      expect(() => generate({ metadata: xml })).toThrow(MetadataError)
      expect(() => generate({ metadata: xml })).toThrow(/folder's index — refusing to generate/)
    },
  )

  it('names each offender and where it stands', () => {
    const xml = fixture.replace('NavigationProperty Name="Склад"', 'NavigationProperty Name="Склад}"')
    expect(() => generate({ metadata: xml })).toThrow(
      'EntityType "AccumulationRegister_Товары_RecordType": NavigationProperty "Склад}"',
    )
  })

  it.each([['trade_v11.5.xml'], ['bp_v3.0.xml']])('accepts every name of the snapshot %s', (file) => {
    expect(() => assertIdentifierNames(parseEdmx(readFileSync(join(snapshotsDir, file), 'utf8')))).not.toThrow()
  })
})
