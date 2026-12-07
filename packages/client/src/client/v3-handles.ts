// packages/client/src/client/v3-handles.ts

import { guardWrite } from '../concurrency.js'
import { type DataShape, DEFAULT_SHAPE } from '../connection.js'
import { parseReplyJson, readCompositeScalar, readScalar, scalarOf } from '../edm.js'
import { InvalidArgumentError } from '../errors.js'
import { buildFunctionUrl } from '../functions.js'
import type { Scrub } from '../http/secrets.js'
import { OneCDateTime } from '../one-c-datetime.js'
import { setOwn } from '../own-key.js'
import { parseOptsFor, parseV3Single, refuseErrorBody } from '../parser.js'
import { requireSetSchema } from '../query/schema-check.js'
import { readFormat } from '../read-format.js'
import { dateTime } from '../scalars.js'
import { isCompositeReference, schemaOfSet } from '../schema-lookup.js'
import { ONEC_EMPTY_DATE } from '../types/core.js'
import { buildV3KeyUrl, type EntityKey, encodeSegment, formatKey } from '../url-builder.js'
import type { EntitySchema } from '../validate.js'
import { type ReadStreamResult, readStream, type WriteStreamInput, writeStream } from '../value-storage.js'
import { callOptions, type MutationOptions, mutationOptions, NO_CALL_OPTIONS, type RequestOptions } from './options.js'
import { type ODataV3Client, readReply, type SchemaView, schemaView } from './v3-client.js'

/**
 * V3 entity-set-level handle. Currently exposes only `.create(body)` (POST to set).
 * Returned by `client.entity(set)` without a key.
 */
export class V3EntitySetHandle<T> {
  private extraHeaders: Record<string, string> = {}

  constructor(
    private readonly client: ODataV3Client<unknown>,
    private readonly entitySet: string,
  ) {}

  /**
   * Chainable: add a header to subsequent mutations on this handle.
   *
   * Headers merge case-insensitively against `baseHeaders` — for example,
   * `.withHeader('authorization', '...')` overrides the library's `Authorization`
   * basic-auth header regardless of casing. Later `withHeader` calls override
   * earlier ones on the same case-insensitive name.
   *
   * Library-managed headers **cannot** be overridden on write operations:
   * `Content-Type` (always `application/json` when there's a body) wins against
   * any `withHeader` attempt, and so does the `Accept` of a type with a
   * ValueStorage (`application/json;odata=minimalmetadata`, which brings the
   * storage's `_Type` — #289). Content-Length is set by fetch/undici from the
   * body, except an explicit `Content-Length: 0` on a body-less write.
   */
  withHeader(name: string, value: string): this {
    setHeader(this.extraHeaders, name, value)
    return this
  }

  /** POST a new entity. Returns the full entity (including auto-`Ref_Key` + `DataVersion`). */
  async create(body: Partial<T>, opts?: RequestOptions): Promise<T> {
    const call = callOptions(opts)
    const at = schemaView(this.client)
    const payload = this.client.prepareWrite(this.entitySet, body, 'POST')
    const url = `${this.client.baseUrl}/${encodeSegment(this.entitySet)}`
    const format = entityFormat(at, this.entitySet)
    const raw = await this.client.transportPost(url, payload, call, this.entitySet, this.extraHeaders, format)
    // 1С made the entity: an error reading its reply says so, with the key the reply names by the schema's (#370, #375).
    const { value } = await readReply(
      this.client,
      at,
      this.entitySet,
      raw.scrub,
      (view) => parseV3Single<T>(raw.body, parseOptsFor(view, this.entitySet, raw.scrub)),
      { signal: call.signal, written: { key: (view) => createdKey(raw.body, view, this.entitySet, raw.scrub) } },
    )
    return value
  }
}

/**
 * V3-aware entity handle. Supports GET + the full mutation surface
 * (patch / put / delete / markForDeletion / unmarkForDeletion / writeStream).
 *
 * Pass `{ expectVersion: v }` in `MutationOptions` to enable per-mutation
 * optimistic-concurrency: the library issues a GET, compares `DataVersion`,
 * and throws `ConcurrencyError` before the mutation if they differ. A mutation
 * so guarded is sent once — never retried (`MutationOptions.expectVersion`).
 */
export class V3EntityHandle<T> {
  private extraHeaders: Record<string, string> = {}

  constructor(
    private readonly client: ODataV3Client<unknown>,
    private readonly entitySet: string,
    private readonly key: EntityKey,
  ) {}

  /** The schema of the set the key addresses — its fields' types write a composite key. */
  private keySchema(at: SchemaView = schemaView(this.client)): EntitySchema {
    return requireSetSchema(at.metadataIndex, this.entitySet, at.loadedAt).schema
  }

  /**
   * The key as it stands at the start of ONE call. A composite key is the
   * caller's object, read live so a reused handle follows it; within a call the
   * `expectVersion` check and the mutation it guards use this one copy, so a
   * change to the object in between cannot aim them at two rows.
   */
  private keyNow(): EntityKey {
    const key = this.key
    if (typeof key !== 'object' || key === null || Array.isArray(key)) return key
    // A value that is itself mutable is fixed too — a Date copied, a Number / String / Boolean object read once
    // into the primitive it holds — or a change in between would still split the two requests.
    return Object.fromEntries(
      Object.entries(key).map(([k, v]) => {
        const instant = dateTime(v)
        if (instant !== undefined) return [k, new Date(instant)]
        // A OneCDateTime read through its wire text, once: a proxy over one cannot move it in between.
        return [k, OneCDateTime.isOneCDateTime(v) ? OneCDateTime.parse(String(v)) : scalarOf(v)]
      }),
    ) as EntityKey
  }

  /**
   * Chainable: add a header to subsequent mutations on this handle. Headers
   * persist across mutations on the same handle, and go with all of a
   * mutation's requests — `writeStream()`'s PATCH, and the `DataVersion` read
   * an `expectVersion` makes before the write (the headers as they stood when
   * the mutation was called). `get()` and `readStream()` do not send them.
   *
   * Merge semantics match `V3EntitySetHandle.withHeader`: case-insensitive
   * override against `baseHeaders` (e.g. `.withHeader('authorization', ...)`
   * overrides the basic-auth header), later `withHeader` calls win against
   * earlier ones on the same case-insensitive name, and the library-managed
   * `Content-Type` header — and the `Accept` of a type with a ValueStorage —
   * wins against any `withHeader` attempt on write operations.
   */
  withHeader(name: string, value: string): this {
    setHeader(this.extraHeaders, name, value)
    return this
  }

  async get(opts?: RequestOptions): Promise<T> {
    const call = callOptions(opts)
    const key = this.keyNow()
    const at = schemaView(this.client)
    const format = entityFormat(at, this.entitySet)
    const url = buildV3KeyUrl(
      this.client.baseUrl,
      this.entitySet,
      key,
      this.client.serverTimezone,
      this.keySchema(at),
      format,
    )
    const raw = await this.client.transportGet(url, call, format)
    const { value } = await readReply(
      this.client,
      at,
      this.entitySet,
      raw.scrub,
      (view) => parseV3Single<T>(raw.body, parseOptsFor(view, this.entitySet, raw.scrub)),
      { signal: call.signal },
    )
    return value
  }

  /** Partial update via PATCH. Returns the full updated entity. */
  async patch(body: Partial<T>, opts?: MutationOptions): Promise<T> {
    const [call, expected] = mutationOptions(opts)
    const key = this.keyNow()
    const at = schemaView(this.client)
    const payload = this.client.prepareWrite(this.entitySet, body, 'PATCH')
    // One set of headers for the check and the write, as they stood when the call was made (#331).
    const headers = { ...this.extraHeaders }
    // The URL is built before the check, from the one key and schema of this call: the write goes where the
    // check looked.
    const format = entityFormat(at, this.entitySet)
    const url = buildV3KeyUrl(
      this.client.baseUrl,
      this.entitySet,
      key,
      this.client.serverTimezone,
      this.keySchema(at),
      format,
    )
    const writeOpts =
      expected === undefined
        ? call
        : await guardWrite(this.client, this.entitySet, key, expected, call, headers, at.metadataIndex)
    const raw = await this.client.transportPatch(url, payload, writeOpts, this.entitySet, headers, format)
    // 1С made the change: an error reading its reply says so, with the call's key (#370). The signal is the one
    // the write went with — read once, before the expectVersion check.
    const { value } = await readReply(
      this.client,
      at,
      this.entitySet,
      raw.scrub,
      (view) => parseV3Single<T>(raw.body, parseOptsFor(view, this.entitySet, raw.scrub)),
      { signal: writeOpts.signal, written: { key: () => key } },
    )
    return value
  }

  /** Full replacement via PUT. Returns the full updated entity. */
  async put(body: T, opts?: MutationOptions): Promise<T> {
    const [call, expected] = mutationOptions(opts)
    const key = this.keyNow()
    const at = schemaView(this.client)
    const payload = this.client.prepareWrite(this.entitySet, body, 'PUT')
    // One set of headers for the check and the write, as they stood when the call was made (#331).
    const headers = { ...this.extraHeaders }
    // The URL is built before the check, from the one key and schema of this call: the write goes where the
    // check looked.
    const format = entityFormat(at, this.entitySet)
    const url = buildV3KeyUrl(
      this.client.baseUrl,
      this.entitySet,
      key,
      this.client.serverTimezone,
      this.keySchema(at),
      format,
    )
    const writeOpts =
      expected === undefined
        ? call
        : await guardWrite(this.client, this.entitySet, key, expected, call, headers, at.metadataIndex)
    const raw = await this.client.transportPut(url, payload, writeOpts, this.entitySet, headers, format)
    // 1С made the change: an error reading its reply says so, with the call's key (#370). The signal is the one
    // the write went with — read once, before the expectVersion check.
    const { value } = await readReply(
      this.client,
      at,
      this.entitySet,
      raw.scrub,
      (view) => parseV3Single<T>(raw.body, parseOptsFor(view, this.entitySet, raw.scrub)),
      { signal: writeOpts.signal, written: { key: () => key } },
    )
    return value
  }

  /** Physical DELETE. Returns void on 204. */
  async delete(opts?: MutationOptions): Promise<void> {
    const [call, expected] = mutationOptions(opts)
    const at = schemaView(this.client)
    requireSetSchema(at.metadataIndex, this.entitySet, at.loadedAt)
    const key = this.keyNow()
    // One set of headers for the check and the write, as they stood when the call was made (#331).
    const headers = { ...this.extraHeaders }
    const url = buildV3KeyUrl(this.client.baseUrl, this.entitySet, key, this.client.serverTimezone, this.keySchema(at))
    const writeOpts =
      expected === undefined
        ? call
        : await guardWrite(this.client, this.entitySet, key, expected, call, headers, at.metadataIndex)
    const raw = await this.client.transportDelete(url, writeOpts, this.entitySet, headers)
    refuseErrorBody(raw.body, 'Expected a successful delete', raw.scrub)
  }

  /** PATCH `DeletionMark: true`. NOT cascading (one-record flag flip). */
  async markForDeletion(opts?: MutationOptions): Promise<T> {
    return this.patch({ DeletionMark: true } as unknown as Partial<T>, opts)
  }

  /** PATCH `DeletionMark: false`. */
  async unmarkForDeletion(opts?: MutationOptions): Promise<T> {
    return this.patch({ DeletionMark: false } as unknown as Partial<T>, opts)
  }

  /** Read `ХранилищеЗначения` content via GET `<entity>/<prop>/$value`. */
  async readStream(prop: string, opts?: RequestOptions): Promise<ReadStreamResult> {
    const call = callOptions(opts)
    // An entity of a set: a virtual table has no entities to read a stream of.
    requireSetSchema(this.client.metadataIndex, this.entitySet)
    const key = this.keyNow()
    return readStream(this.client, this.entitySet, key, prop, call)
  }

  /** Write `ХранилищеЗначения` content via PATCH (sets `<prop>_Type` and `<prop>_Base64Data`). */
  async writeStream(prop: string, input: WriteStreamInput, opts?: MutationOptions): Promise<void> {
    const [call, expected] = mutationOptions(opts)
    // The storage is checked before any request — the `expectVersion` read included.
    const at = schemaView(this.client)
    const { schema } = requireSetSchema(at.metadataIndex, this.entitySet, at.loadedAt)
    // The two fields the PATCH writes must both be the schema's — `valueStorages` aside, which an index may omit.
    const has = (name: string) => Object.hasOwn(schema.properties, name)
    if (typeof prop !== 'string' || !has(`${prop}_Base64Data`) || !has(`${prop}_Type`)) {
      throw new InvalidArgumentError(
        `writeStream: ${typeof prop === 'string' ? JSON.stringify(prop) : `a ${typeof prop}`} is no ValueStorage of ${this.entitySet} in the schema (no ${typeof prop === 'string' ? `${prop}_Base64Data / ${prop}_Type` : 'such fields'})`,
        { argument: 'prop', received: prop },
      )
    }
    const key = this.keyNow()
    // The content as it stood when the call was made — both halves strings: one left out would write the other
    // alone, a type without its bytes or bytes under the old type.
    const { contentType, base64Data } = input ?? ({} as Partial<WriteStreamInput>)
    if (typeof contentType !== 'string' || typeof base64Data !== 'string') {
      throw new InvalidArgumentError('writeStream: input must carry both contentType and base64Data as strings', {
        argument: 'input',
        received: input,
      })
    }
    // Put in wire form before the check, as `patch()`'s body is: the check may take a while, and a refresh landing
    // during it does not judge the body again (#404).
    const content = this.client.prepareWrite(
      this.entitySet,
      { [`${prop}_Type`]: contentType, [`${prop}_Base64Data`]: base64Data },
      'PATCH',
    )
    // One set of headers for the check and the write, as they stood when the call was made (#331).
    const headers = { ...this.extraHeaders }
    // The write's URL from the same key and snapshot as the check, before it, as `patch()` / `put()` / `delete()`
    // build theirs: a refresh landing during the check cannot aim the PATCH at a key the check did not read (#404).
    const url = buildV3KeyUrl(this.client.baseUrl, this.entitySet, key, this.client.serverTimezone, schema)
    const writeOpts =
      expected === undefined
        ? call
        : await guardWrite(this.client, this.entitySet, key, expected, call, headers, at.metadataIndex)
    return writeStream(this.client, this.entitySet, url, content, writeOpts, headers)
  }
}

/**
 * Typed helper for document operations. Sugar over `client.functions[set].Post`
 * and `Unpost`. Spec §4.5 — instance-bound write FIs that take `ref` as the
 * primary identifier.
 */
export class V3DocumentHandle {
  constructor(
    private readonly client: ODataV3Client<unknown>,
    private readonly entitySet: string,
    private readonly key: string,
  ) {}

  /** Post (provesti) the document. URL: `<set>(<key>)/Post()?args`. */
  async post(args: Record<string, unknown> = {}): Promise<void> {
    requireSetSchema(this.client.metadataIndex, this.entitySet)
    const url = buildFunctionUrl(
      this.client.baseUrl,
      this.entitySet,
      'Post',
      { ref: this.key },
      args,
      this.client.serverTimezone,
    )
    const raw = await this.client.transportPost(url, undefined, NO_CALL_OPTIONS, this.entitySet)
    refuseErrorBody(raw.body, 'Expected a successful Post()', raw.scrub)
  }

  /** Unpost (otmenit' provedenie) the document. URL: `<set>(<key>)/Unpost()`. */
  async unpost(): Promise<void> {
    requireSetSchema(this.client.metadataIndex, this.entitySet)
    const url = buildFunctionUrl(
      this.client.baseUrl,
      this.entitySet,
      'Unpost',
      { ref: this.key },
      {},
      this.client.serverTimezone,
    )
    const raw = await this.client.transportPost(url, undefined, NO_CALL_OPTIONS, this.entitySet)
    refuseErrorBody(raw.body, 'Expected a successful Unpost()', raw.scrub)
  }
}

/**
 * The JSON format an entity of `entitySet` comes back in — `get()` and the
 * entity `create()` / `patch()` / `put()` return: `minimalmetadata` where its
 * type has a ValueStorage, whose `_Type` 1С withholds in `nometadata` (#289).
 */
function entityFormat(at: SchemaView, entitySet: string): string {
  const index = at.metadataIndex
  // An entity is one of a set — a virtual table (`<Set>/<Function>(…)`) has none to address by key.
  return readFormat(index, requireSetSchema(index, entitySet, at.loadedAt).schema)
}

/**
 * Set `name` in a handle's headers, dropping any entry of the same name in another case first: the merge keeps the
 * one met last in insertion order, and an assignment to a key already there keeps its place — so after
 * `Authorization`, `authorization`, `Authorization` the second would otherwise still win.
 */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key]
  }
  headers[name] = value
}

/**
 * The key of the entity a `create()` made, as its reply names it — read by the
 * key the set's schema declares (`EntitySchema.key`, #375), in the snapshot
 * `at` the reply was read by last: a lone `Edm.Guid` key (a catalog's, a
 * document's `Ref_Key`) as the GUID string; any other — a register's record
 * set's `Recorder` / `Recorder_Type`, an information register's period and
 * dimensions — as an object of its fields. Each field is read as the reply's
 * own reading reads it (`readScalar`, by the client's zone and shape, numbers
 * checked against the text 1С sent; an enumeration's member as its name): an
 * `Edm.DateTime` a `OneCDateTime` (the empty date `ONEC_EMPTY_DATE`), an
 * `Edm.Int64` per `int64Mode`, a fractional per `decimalMode` — the form a
 * read of that entity gives, and `entity(set, key)` takes back. `undefined`
 * where the schema declares no key (an index stored without one names none —
 * rebuild it), the reply is no JSON object, any key field is missing, `null`
 * or not of its type, the key is none `entity(set, key)` would write
 * (`formatKey`), or it quotes the credentials the request sent (`scrub`,
 * #364): never a key in part, never one guessed from a value.
 */
function createdKey(body: string, at: SchemaView, entitySet: string, scrub: Scrub | undefined): EntityKey | undefined {
  const schema = schemaOfSet(at.metadataIndex, entitySet)
  const key = schema?.key
  if (schema === undefined || key === undefined || key.length === 0) return undefined
  const shape = at.shape ?? DEFAULT_SHAPE
  let parsed: unknown
  try {
    parsed = parseReplyJson(body, shape)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const reply = parsed as Record<string, unknown>
  const fields: Record<string, string | number | bigint | boolean | OneCDateTime> = {}
  for (const name of key) {
    const value = keyField(reply, name, schema, at, shape)
    // A field quoting the credentials sent — a proxy's echo — makes no key to hand on (#364).
    if (value === undefined || (typeof value === 'string' && scrub !== undefined && scrub(value) !== value)) {
      return undefined
    }
    setOwn(fields, name, value)
  }
  // A lone GUID key — a catalog's, a document's `Ref_Key` — is the key itself, as `entity(set, key)` takes it.
  const only = key.length === 1 ? fields[key[0] as string] : undefined
  const found: EntityKey =
    typeof only === 'string' && schema.properties[key[0] as string]?.type === 'Edm.Guid' ? only : fields
  try {
    // A key `entity(set, key)` would refuse is none to hand on.
    formatKey(found, at.serverTimezone, schema)
  } catch {
    return undefined
  }
  return found
}

/** One key field of the reply, read by its schema type — else `undefined`. */
function keyField(
  reply: Record<string, unknown>,
  name: string,
  schema: EntitySchema,
  at: SchemaView,
  shape: DataShape,
): string | number | bigint | boolean | OneCDateTime | undefined {
  const type = Object.hasOwn(schema.properties, name) ? schema.properties[name]?.type : undefined
  if (type === undefined || !Object.hasOwn(reply, name) || reply[name] === null) return undefined
  let value: unknown
  const ctx = { serverTimezone: at.serverTimezone, shape }
  // A composite-type key field reads by the `<P>_Type` the reply names, as the reply's own reading reads it (#389);
  // the key writes it back as its text.
  const typeKey = `${name}_Type`
  const named = isCompositeReference(schema, name) && Object.hasOwn(reply, typeKey) ? reply[typeKey] : undefined
  if (typeof named === 'string' && named.startsWith('Edm.')) {
    try {
      value = readCompositeScalar(reply[name], named, ctx, name, typeKey)
    } catch {
      return undefined
    }
    return value === null ? ONEC_EMPTY_DATE : isKeyValue(value) ? value : undefined
  }
  try {
    // An enumeration's member is its name, a string — as the reply's own reading reads it.
    value = readScalar(
      reply[name],
      type.startsWith('Edm.') ? type : 'Edm.String',
      {
        serverTimezone: at.serverTimezone,
        shape,
      },
      name,
    )
  } catch {
    return undefined
  }
  // The empty date reads as `null`; a key writes it as its wire text.
  if (value === null && type === 'Edm.DateTime') return ONEC_EMPTY_DATE
  return isKeyValue(value) ? value : undefined
}

/** A value an `EntityKey` field holds — the empty date (`null`) and anything else none. */
function isKeyValue(v: unknown): v is string | number | bigint | boolean | OneCDateTime {
  return (
    typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'bigint' ||
    typeof v === 'boolean' ||
    OneCDateTime.isOneCDateTime(v)
  )
}
