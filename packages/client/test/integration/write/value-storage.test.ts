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

/** Where CI collects what the test warns of — a created record its marker does not find — for the step after the tests to show as warnings (ci.yml). */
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
      // What the stand itself refuses — 1С's business logic (`ПередЗаписью`
      // and the like) on creating or writing the record, or no folder to own
      // it — fails the test in CI: both stands accepted the record (created by
      // run 47243037503 — trade_v11.5 cd787455-ef82-11f1-abcc-00155d102d01,
      // bp_v3.0 cfa5405f-ef82-11f1-abcc-00155d102d01), so a refusal there is
      // news. Locally it is a warning and a skip. Any other error — transport,
      // HTTP, a failed lookup — fails the test everywhere.
      const refused = (what: string): never => {
        if (process.env.CI === 'true') throw new Error(`[value-storage] ${fixture.id}: ${what}`)
        return ctx.skip(annotate(fixture.id, `${what} — skipping`))
      }
      const own = await ensureOwnRecord(client, vs, fixture.id)
      if ('refused' in own) return refused(own.refused)
      const refKey = own.refKey

      const text = `1c-odata ValueStorage round-trip ${new Date().toISOString()} ${Math.random()}`
      try {
        await client
          .entity(vs.catalogName, refKey)
          .writeStream(
            vs.field,
            { contentType: 'application/octet-stream', base64Data: Buffer.from(text, 'utf8').toString('base64') },
            { timeout: 30_000 },
          )
      } catch (err) {
        if (!(err instanceof BusinessError)) throw err
        return refused(`1С refused writeStream on ${vs.catalogName}/${refKey}: ${err.message}`)
      }

      const back = await client.entity(vs.catalogName, refKey).readStream(vs.field, { timeout: 30_000 })
      expect(Buffer.from(await drain(back.body)).toString('utf8')).toBe(text)
      // Up to six requests of 30 s each on the run that creates the record.
    }, 200_000)
  })
}

/**
 * Warn, and in CI note it for the step after the tests to show as an
 * annotation (ci.yml). Returns the line, for the skip.
 */
function annotate(fixtureId: string, what: string): string {
  const note = `[value-storage] ${fixtureId}: ${what.replace(/\s+/g, ' ')}`
  console.warn(note)
  const dir = process.env.RUNNER_TEMP
  if (process.env.CI === 'true' && dir) appendFileSync(join(dir, WARNINGS_FILE), `${note}\n`)
  return note
}

/**
 * The test's own record — found by its marker, else created under the first
 * folder and kept. `refused` where the stand will not have one: no folder,
 * or 1С's business logic refusing the record.
 */
async function ensureOwnRecord(
  client: ReturnType<typeof makeClient>,
  vs: ValueStorage,
  fixtureId: string,
): Promise<{ refKey: string } | { refused: string }> {
  const found = await findOwnRecord(client, vs)
  if (found !== undefined) return { refKey: found }
  const owner = await findOwner(client, vs)
  if (owner === undefined)
    return { refused: `no ${vs.owner.catalogName} record to own the test's ${vs.catalogName} record` }
  let refKey: string
  try {
    refKey = await createOwnRecord(client, vs, owner)
  } catch (err) {
    if (!(err instanceof BusinessError)) throw err
    return { refused: `1С refused creating the test's ${vs.catalogName} record: ${err.message}` }
  }
  // 1С may rewrite the name on write; then the next run would not find this record and create another.
  if ((await findOwnRecord(client, vs)) !== refKey) {
    annotate(
      fixtureId,
      `the ${vs.catalogName} record ${refKey} created for the test is not found by its marker ${MARKER} — the next run would create another`,
    )
  }
  return { refKey }
}

/** The record of `vs.catalogName` marked {@link MARKER} and not marked for deletion, if there is one. */
async function findOwnRecord(client: ReturnType<typeof makeClient>, vs: ValueStorage): Promise<string | undefined> {
  const found = await client
    .query<{ Ref_Key: string; Description: string; DeletionMark: boolean }>(vs.catalogName)
    .filter((f) => and(f.Description.eq(MARKER), f.DeletionMark.eq(false)))
    .select('Ref_Key')
    .top(1)
    .get({ timeout: 30_000 })
  return found.value[0]?.Ref_Key
}

/** The first record of `vs.owner.catalogName` not marked for deletion — the owner of a record created here. */
async function findOwner(client: ReturnType<typeof makeClient>, vs: ValueStorage): Promise<string | undefined> {
  const owners = await client
    .query<{ Ref_Key: string; DeletionMark: boolean }>(vs.owner.catalogName)
    .filter((f) => f.DeletionMark.eq(false))
    .select('Ref_Key')
    .top(1)
    .get({ timeout: 30_000 })
  return owners.value[0]?.Ref_Key
}

/** Create the test's own record under `owner`, kept for the next run. */
async function createOwnRecord(
  client: ReturnType<typeof makeClient>,
  vs: ValueStorage,
  owner: string,
): Promise<string> {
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
