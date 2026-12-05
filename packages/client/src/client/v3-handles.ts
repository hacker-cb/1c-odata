// packages/client/src/client/v3-handles.ts

import { guardWrite } from '../concurrency.js'
import { scalarOf } from '../edm.js'
import { InvalidArgumentError } from '../errors.js'
import { buildFunctionUrl } from '../functions.js'
import { OneCDateTime } from '../one-c-datetime.js'
import { parseOptsFor, parseV3Single, refuseErrorBody } from '../parser.js'
import { requireSetSchema } from '../query/schema-check.js'
import { readFormat } from '../read-format.js'
import { dateTime, GUID_RE } from '../scalars.js'
import { schemaOfSet } from '../schema-lookup.js'
import { buildV3KeyUrl, type EntityKey, encodeSegment } from '../url-builder.js'
import type { EntitySchema } from '../validate.js'
import { type ReadStreamResult, readStream, type WriteStreamInput, writeStream } from '../value-storage.js'
import type { MutationOptions, RequestOptions } from './options.js'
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
  async create(body: Partial<T>, opts: RequestOptions = {}): Promise<T> {
    const at = schemaView(this.client)
    const payload = this.client.prepareWrite(this.entitySet, body, 'POST')
    const url = `${this.client.baseUrl}/${encodeSegment(this.entitySet)}`
    const format = entityFormat(at, this.entitySet)
    const raw = await this.client.transportPost(url, payload, opts, this.entitySet, this.extraHeaders, format)
    // 1С made the entity: an error reading its reply says so, with the key the reply names by the schema's (#370, #375).
    const { value } = await readReply(
      this.client,
      at,
      this.entitySet,
      raw.scrub,
      (view) => parseV3Single<T>(raw.body, parseOptsFor(view, this.entitySet, raw.scrub)),
      { signal: opts.signal, written: { key: () => createdKey(raw.body, at, this.entitySet) } },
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

  async get(opts: RequestOptions = {}): Promise<T> {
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
    const raw = await this.client.transportGet(url, opts, format)
    const { value } = await readReply(
      this.client,
      at,
      this.entitySet,
      raw.scrub,
      (view) => parseV3Single<T>(raw.body, parseOptsFor(view, this.entitySet, raw.scrub)),
      { signal: opts.signal },
    )
    return value
  }

  /** Partial update via PATCH. Returns the full updated entity. */
  async patch(body: Partial<T>, opts: MutationOptions = {}): Promise<T> {
    const key = this.keyNow()
    const at = schemaView(this.client)
    const payload = this.client.prepareWrite(this.entitySet, body, 'PATCH')
    const expected = opts.expectVersion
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
        ? opts
        : await guardWrite(this.client, this.entitySet, key, expected, opts, headers, at.metadataIndex)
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
  async put(body: T, opts: MutationOptions = {}): Promise<T> {
    const key = this.keyNow()
    const at = schemaView(this.client)
    const payload = this.client.prepareWrite(this.entitySet, body, 'PUT')
    const expected = opts.expectVersion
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
        ? opts
        : await guardWrite(this.client, this.entitySet, key, expected, opts, headers, at.metadataIndex)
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
  async delete(opts: MutationOptions = {}): Promise<void> {
    const at = schemaView(this.client)
    requireSetSchema(at.metadataIndex, this.entitySet, at.loadedAt)
    const key = this.keyNow()
    const expected = opts.expectVersion
    // One set of headers for the check and the write, as they stood when the call was made (#331).
    const headers = { ...this.extraHeaders }
    const url = buildV3KeyUrl(this.client.baseUrl, this.entitySet, key, this.client.serverTimezone, this.keySchema(at))
    const writeOpts =
      expected === undefined
        ? opts
        : await guardWrite(this.client, this.entitySet, key, expected, opts, headers, at.metadataIndex)
    const raw = await this.client.transportDelete(url, writeOpts, this.entitySet, headers)
    refuseErrorBody(raw.body, 'Expected a successful delete', raw.scrub)
  }

  /** PATCH `DeletionMark: true`. NOT cascading (one-record flag flip). */
  async markForDeletion(opts: MutationOptions = {}): Promise<T> {
    return this.patch({ DeletionMark: true } as unknown as Partial<T>, opts)
  }

  /** PATCH `DeletionMark: false`. */
  async unmarkForDeletion(opts: MutationOptions = {}): Promise<T> {
    return this.patch({ DeletionMark: false } as unknown as Partial<T>, opts)
  }

  /** Read `ХранилищеЗначения` content via GET `<entity>/<prop>/$value`. */
  async readStream(prop: string, opts: RequestOptions = {}): Promise<ReadStreamResult> {
    // An entity of a set: a virtual table has no entities to read a stream of.
    requireSetSchema(this.client.metadataIndex, this.entitySet)
    const key = this.keyNow()
    return readStream(this.client, this.entitySet, key, prop, opts)
  }

  /** Write `ХранилищеЗначения` content via PATCH (sets `<prop>_Type` and `<prop>_Base64Data`). */
  async writeStream(prop: string, input: WriteStreamInput, opts: MutationOptions = {}): Promise<void> {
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
    // The content as it stood when the call was made, as `patch()`'s body is: the check may take a while.
    const content: WriteStreamInput = { contentType: input.contentType, base64Data: input.base64Data }
    const expected = opts.expectVersion
    // One set of headers for the check and the write, as they stood when the call was made (#331).
    const headers = { ...this.extraHeaders }
    const writeOpts =
      expected === undefined
        ? opts
        : await guardWrite(this.client, this.entitySet, key, expected, opts, headers, at.metadataIndex)
    return writeStream(this.client, this.entitySet, key, prop, content, writeOpts, headers)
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
    const raw = await this.client.transportPost(url, undefined, {}, this.entitySet)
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
    const raw = await this.client.transportPost(url, undefined, {}, this.entitySet)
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
 * key the set's schema declares (`EntitySchema.key`, #375): a `['Ref_Key']`
 * typed `Edm.Guid` as the GUID string (a catalog's, a document's); any other —
 * a register's record set's `Recorder` / `Recorder_Type`, an independent
 * information register's `Period` and dimensions — as an object of its fields,
 * each read by its type: an `Edm.Guid` a GUID string, an `Edm.String` a string,
 * an `Edm.Boolean` a boolean, an integer type a safe integer (from a JSON number
 * or the decimal text OData V3 writes `Edm.Int64` as), an `Edm.DateTime` a
 * `OneCDateTime` in `serverTimezone` — as `entity(set, key)` takes it back.
 * `undefined` where the schema declares no key, the reply is no JSON object, or
 * any key field is missing or of another kind: never a key in part, never one
 * guessed from a value.
 */
function createdKey(body: string, at: SchemaView, entitySet: string): EntityKey | undefined {
  const schema = schemaOfSet(at.metadataIndex, entitySet)
  const key = schema?.key
  if (schema === undefined || key === undefined || key.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const reply = parsed as Record<string, unknown>
  const fields: Record<string, string | number | boolean | OneCDateTime> = {}
  for (const name of key) {
    const type = Object.hasOwn(schema.properties, name) ? schema.properties[name]?.type : undefined
    if (type === undefined || !Object.hasOwn(reply, name)) return undefined
    const value = keyValue(reply[name], type, at.serverTimezone)
    if (value === undefined) return undefined
    fields[name] = value
  }
  // A lone GUID key — a catalog's, a document's `Ref_Key` — is the key itself, as `entity(set, key)` takes it.
  const only = key.length === 1 ? fields[key[0] as string] : undefined
  if (only !== undefined && schema.properties[key[0] as string]?.type === 'Edm.Guid') return only as string
  return fields
}

/** One key field of a reply, read by its Edm `type` — else `undefined`: no key is read off a value of another kind. */
function keyValue(
  v: unknown,
  type: string,
  serverTimezone: string,
): string | number | boolean | OneCDateTime | undefined {
  switch (type) {
    case 'Edm.Guid':
      return typeof v === 'string' && GUID_RE.test(v) ? v : undefined
    case 'Edm.String':
      return typeof v === 'string' ? v : undefined
    case 'Edm.Boolean':
      return typeof v === 'boolean' ? v : undefined
    case 'Edm.DateTime':
      if (typeof v !== 'string') return undefined
      try {
        return OneCDateTime.parse(v, serverTimezone)
      } catch {
        return undefined
      }
    case 'Edm.Byte':
    case 'Edm.SByte':
    case 'Edm.Int16':
    case 'Edm.Int32':
    case 'Edm.Int64': {
      const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : Number.NaN
      return Number.isSafeInteger(n) ? n : undefined
    }
    default:
      return undefined
  }
}
