import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEdmx } from '@1c-odata/metadata'
import { describe, expect, it } from 'vitest'
import { assertIdentifierNames } from '../../../src/codegen/name-check.js'

const here = dirname(fileURLToPath(import.meta.url))
const snapshotsDir = resolve(here, '../../../../../snapshots')

// #338: every name of a real 1С `$metadata` is a 1С identifier — the check refuses none of the snapshots.
describe('integration: $metadata name check on the snapshots', () => {
  it.each([['trade_v11.5.xml'], ['bp_v3.0.xml']])(
    'accepts every name of %s',
    (file) => {
      expect(() => assertIdentifierNames(parseEdmx(readFileSync(join(snapshotsDir, file), 'utf8')))).not.toThrow()
    },
    60_000,
  )
})
