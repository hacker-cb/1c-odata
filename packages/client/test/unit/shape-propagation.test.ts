import { describe, expect, it } from 'vitest'
import type { Connection } from '../../src/connection.js'
import { parseV3Single } from '../../src/parser.js'
import { clientOptionsFromConnection } from '../../src/runtime.js'

const baseConn: Connection = {
  baseUrl: 'http://example.com',
  auth: { username: 'u', password: 'p' },
  serverTimezone: 'Europe/Moscow',
}

describe('clientOptionsFromConnection — shape propagation', () => {
  it('forwards Connection.shape into options.shape', () => {
    const opts = clientOptionsFromConnection({
      ...baseConn,
      shape: { int64Mode: 'string', decimalMode: 'string' },
    })
    expect(opts.shape).toEqual({ int64Mode: 'string', decimalMode: 'string' })
  })

  it('does NOT add shape field when Connection.shape is undefined', () => {
    const opts = clientOptionsFromConnection(baseConn)
    expect('shape' in opts).toBe(false)
  })
})

describe("parser — the shape is the client's, the index holds none (#367)", () => {
  // Synthetic minimal body: just the field we want to test.
  const body = JSON.stringify({
    'odata.metadata': 'http://x/$metadata#X',
    BigNum: '12345',
  })
  const metadataIndex = {
    schemaNamespace: 'StandardODATA',
    schemas: { X: { properties: { BigNum: { type: 'Edm.Int64', nullable: false } } } },
    entitySetToType: { X: 'X' },
  }

  it('applies opts.shape', () => {
    const result = parseV3Single<{ BigNum: string | number | bigint }>(body, {
      serverTimezone: 'Europe/Moscow',
      typeHint: 'X',
      metadataIndex,
      shape: { int64Mode: 'string', decimalMode: 'number' },
    })
    expect(result.BigNum).toBe('12345')
    expect(
      parseV3Single<{ BigNum: bigint }>(body, {
        serverTimezone: 'Europe/Moscow',
        typeHint: 'X',
        metadataIndex,
        shape: { int64Mode: 'bigint' },
      }).BigNum,
    ).toBe(12345n)
  })

  it('reads by DEFAULT_SHAPE without opts.shape', () => {
    const result = parseV3Single<{ BigNum: string | number | bigint }>(body, {
      serverTimezone: 'Europe/Moscow',
      typeHint: 'X',
      metadataIndex,
    })
    expect(result.BigNum).toBe(12345)
  })
})
