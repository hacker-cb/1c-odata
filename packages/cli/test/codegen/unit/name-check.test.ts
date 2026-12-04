import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEdmx } from '@1c-odata/metadata'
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
  ])('refuses %s, naming it', (_what, from, to) => {
    const xml = fixture.replace(from, to)
    expect(xml).not.toBe(fixture)
    expect(() => generate({ metadata: xml })).toThrow(/not 1С identifiers .* nothing written/)
  })

  it('names each offender and where it stands', () => {
    const xml = fixture.replace('NavigationProperty Name="Склад"', 'NavigationProperty Name="Склад}"')
    expect(() => generate({ metadata: xml })).toThrow(
      'EntityType AccumulationRegister_Товары_RecordType: NavigationProperty "Склад}"',
    )
  })

  it.each([['trade_v11.5.xml'], ['bp_v3.0.xml']])('accepts every name of the snapshot %s', (file) => {
    expect(() => assertIdentifierNames(parseEdmx(readFileSync(join(snapshotsDir, file), 'utf8')))).not.toThrow()
  })
})
