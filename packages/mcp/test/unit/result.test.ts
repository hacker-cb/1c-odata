import { SchemaMismatchError, UnknownSchemaNameError } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { toolResult } from '../../src/tools/_result.js'

const text = (r: Awaited<ReturnType<typeof toolResult>>): string => (r.content[0] as { text: string }).text

describe('toolResult', () => {
  it('serializes bigint values (int64Mode: "bigint") without throwing', async () => {
    const r = await toolResult(async () => ({
      summary: 'ok',
      data: { lineNumber: 123n, nested: [{ big: 9007199254740993n }] },
    }))
    expect(r.isError).toBeUndefined()
    expect(r.structuredContent).toEqual({ lineNumber: '123', nested: [{ big: '9007199254740993' }] })
    // Compact JSON (no spaces): the data block is machine-read.
    expect(text(r)).toContain('"lineNumber":"123"')
  })

  it('serializes Date values as ISO strings', async () => {
    const r = await toolResult(async () => ({ summary: 'ok', data: { when: new Date('2024-01-02T03:04:05.000Z') } }))
    expect(r.structuredContent).toEqual({ when: '2024-01-02T03:04:05.000Z' })
  })

  it('returns a redacted isError result when the body throws', async () => {
    const r = await toolResult(async () => {
      throw new Error('connect http://u:pw@host failed')
    })
    expect(r.isError).toBe(true)
    expect(text(r)).toBe('connect http://***@host failed')
  })

  it('tells a reply departing from the schema, already reloaded once, to refresh_metadata or leave the fields out (#370, #377)', async () => {
    const r = await toolResult(async () => {
      throw new SchemaMismatchError('The reply carries fields the schema does not declare: value[0].Новое', {
        entitySet: 'Catalog_X',
        fields: ['value[0].Новое'],
        fingerprint: 'f',
      })
    })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(
      /value\[0\]\.Новое.*\. If the base was just changed, run refresh_metadata for this connection, then call again; otherwise leave these fields out \(\$select\)$/,
    )
  })

  it('does not take a reloaded schema refusing the path for a failed reload (#377)', async () => {
    const r = await toolResult(async () => {
      throw new SchemaMismatchError('The reply carries fields the schema does not declare: value[0].Новое', {
        entitySet: 'Catalog_X',
        fields: ['value[0].Новое'],
        fingerprint: 'f',
        cause: new UnknownSchemaNameError('Unknown entity set "Catalog_X"', {
          entitySet: 'Catalog_X',
          place: 'entitySet',
          path: 'Catalog_X',
          segment: 'Catalog_X',
          owner: undefined,
          suggestions: [],
          schemaLoadedAt: undefined,
        }),
      })
    })
    expect(text(r)).toMatch(/If the base was just changed, run refresh_metadata/)
  })

  it('tells a reply whose schema could not be reloaded to refresh_metadata later (#377)', async () => {
    const r = await toolResult(async () => {
      throw new SchemaMismatchError('The reply carries fields the schema does not declare: value[0].Новое', {
        entitySet: 'Catalog_X',
        fields: ['value[0].Новое'],
        fingerprint: 'f',
        cause: new Error('503'),
      })
    })
    expect(text(r)).toMatch(/could not reload the schema for it: run refresh_metadata for this connection later/)
  })
})
