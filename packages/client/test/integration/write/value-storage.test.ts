import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { BusinessError } from '@1c-odata/client'
import { and } from '@1c-odata/client/filter'
import { beforeAll, describe, expect, it } from 'vitest'
import { activeFixtures, type FixtureProfile, makeClient, writesAllowed } from '../helpers.js'

/**
 * The `Description` of the record this test writes to — its own, found by
 * this marker or created once and kept, never someone else's (#335). The
 * test writes its own bytes there and reads them back: nothing to restore,
 * so a run cut off between the two leaves only this record changed.
 */
const MARKER = 'TEST_1C_ODATA_VALUE_STORAGE'

/** Where CI collects what the stand refused, for the step after the tests to show as warnings (ci.yml). */
const WARNINGS_FILE = 'onec-live-warnings.txt'

type ValueStorage = NonNullable<FixtureProfile['valueStorage']>

for (const { fixture, profile } of activeFixtures()) {
  describe.skipIf(!writesAllowed() || !profile.valueStorage)(`live write ValueStorage: ${fixture.id}`, () => {
    const vs = profile.valueStorage as ValueStorage
    let client: ReturnType<typeof makeClient>

    beforeAll(() => {
      client = makeClient(fixture)
    })

    it('round-trips a payload through writeStream + readStream on its own record', async (ctx) => {
      // 1С's own business logic (`ПередЗаписью` and the like) may refuse to
      // create or write the record — a BusinessError: until it is known the
      // stand accepts the record, that is a visible warning and a skip, not a
      // failure. Any other error — transport, HTTP — fails the test.
      const refused = (step: string, err: BusinessError): never => {
        const note = `[value-storage] 1С refused ${step} on ${vs.catalogName} on ${fixture.id}: ${err.message.replace(/\s+/g, ' ')} — skipping`
        console.warn(note)
        const dir = process.env.RUNNER_TEMP
        if (process.env.CI === 'true' && dir) appendFileSync(join(dir, WARNINGS_FILE), `${note}\n`)
        return ctx.skip(note)
      }

      let refKey: string
      try {
        refKey = await ownRecord(client, vs)
      } catch (err) {
        if (err instanceof BusinessError) return refused('creating its record', err)
        throw err
      }

      const text = `1c-odata ValueStorage round-trip ${new Date().toISOString()} ${Math.random()}`
      try {
        await client
          .entity(vs.catalogName, refKey)
          .writeStream(
            vs.field,
            { contentType: 'text/plain', base64Data: Buffer.from(text, 'utf8').toString('base64') },
            { timeout: 30_000 },
          )
      } catch (err) {
        if (err instanceof BusinessError) return refused(`writeStream on ${refKey}`, err)
        throw err
      }

      const back = await client.entity(vs.catalogName, refKey).readStream(vs.field, { timeout: 30_000 })
      expect(Buffer.from(await drain(back.body)).toString('utf8')).toBe(text)
    }, 120_000)
  })
}

/**
 * The record of `vs.catalogName` marked {@link MARKER}, not marked for
 * deletion; created under the first such record of `vs.owner.catalogName`
 * when there is none, and kept for the next run.
 */
async function ownRecord(client: ReturnType<typeof makeClient>, vs: ValueStorage): Promise<string> {
  const found = await client
    .query<{ Ref_Key: string; Description: string; DeletionMark: boolean }>(vs.catalogName)
    .filter((f) => and(f.Description.eq(MARKER), f.DeletionMark.eq(false)))
    .select('Ref_Key')
    .top(1)
    .get({ timeout: 30_000 })
  const existing = found.value[0]?.Ref_Key
  if (existing !== undefined) return existing

  const owners = await client
    .query<{ Ref_Key: string; DeletionMark: boolean }>(vs.owner.catalogName)
    .filter((f) => f.DeletionMark.eq(false))
    .select('Ref_Key')
    .top(1)
    .get({ timeout: 30_000 })
  const owner = owners.value[0]?.Ref_Key
  if (owner === undefined) {
    throw new Error(`no ${vs.owner.catalogName} record to own the test's ${vs.catalogName} record`)
  }
  const created = await client.entity<Record<string, unknown> & { Ref_Key: string }>(vs.catalogName).create(
    {
      Description: MARKER,
      [vs.owner.field]: owner,
      [`${vs.owner.field}_Type`]: `StandardODATA.${vs.owner.catalogName}`,
      ТипХраненияФайла: 'ВИнформационнойБазе',
      Расширение: 'txt',
    },
    { timeout: 30_000 },
  )
  console.warn(`[value-storage] created the test's own ${vs.catalogName} record ${created.Ref_Key} (${MARKER})`)
  return created.Ref_Key
}

async function drain(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value !== undefined) chunks.push(value)
  }
  return concat(chunks)
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}
