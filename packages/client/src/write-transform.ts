import { isRawJson, writeCompositeScalar, writeScalar } from './edm.js'
import { InvalidArgumentError } from './errors.js'
import { OneCDateTime } from './one-c-datetime.js'
import { setOwn } from './own-key.js'
import { GUID_RE, isDate } from './scalars.js'
import { isCompositeReference, isEnumType, schemaOfRef, typeNameOfRef } from './schema-lookup.js'
import { type EntitySchema, type MetadataIndex, numberObjectValue } from './validate.js'

/**
 * A write body as the JSON 1С receives — `bigint` as its decimal string (the
 * wire form of `Edm.Int64`; `JSON.stringify` throws on one otherwise, breaking
 * the `int64Mode: 'bigint'` read → write round-trip), `JSON.stringify`'s own
 * rules for everything else. `Date` is the transforms' above: its `toJSON`
 * runs before a replacer sees it.
 *
 * Every field is checked against `schema` — the set's — as it is written, at
 * any depth: a tabular part's rows by their row type, a complex value by its
 * type. A field the schema does not declare — a navigation an `$expand`
 * brought, a composite reference's `<P>_Expanded`, a protocol key (`odata.*`,
 * `…@…`), or a name the base does not have — is an `InvalidArgumentError`
 * whose `argument` is its path: without a type no value can be written (0.14:
 * the schema is required), and none is dropped without a word. So is a value
 * whose form does not fit its declared type (an object or array in an `Edm.*`
 * field, no array in a collection). The check sees what is sent: a `toJSON`'s
 * result, never a field it hides; an `undefined` field, which no JSON carries,
 * is none.
 *
 * A number that is not finite (`NaN`, `±Infinity`, a `Number` object holding
 * one) anywhere — what a `toJSON` returns included — is an
 * `InvalidArgumentError` whose `argument` is its path (`Товары[1].Количество`):
 * no JSON number carries one, and `JSON.stringify` would send it as `null`, a
 * cleared value in 1С where an arithmetic slip was meant (#303). Serialized
 * once, before any request of the write (`ODataV3Client.prepareWrite`), so a
 * getter or a `toJSON` is read once, as it was. `undefined` where the body
 * serializes to nothing (`undefined`, a function, a symbol), as
 * `JSON.stringify` answers: no body goes then, as before.
 *
 * @internal
 */
export function serializeWriteBody(
  body: unknown,
  schema: EntitySchema,
  metadataIndex: MetadataIndex,
): string | undefined {
  // The path of each object or array the serialization has entered, by identity — what a field's is built on.
  const paths = new WeakMap<object, string>()
  // What each entered object or array holds: an entity of a schema, or the items of a collection type.
  const kinds = new WeakMap<object, WriteKind>()
  const json: string | undefined = JSON.stringify(body, function (this: unknown, key: string, v: unknown): unknown {
    const at = pathOf(paths, this, key)
    // A field no JSON carries is none: `JSON.stringify` leaves it out.
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return v
    const kind = kindOf(kinds, this, key, at, v, schema, metadataIndex)
    const n = typeof v === 'number' ? v : numberObjectValue(v)
    if (n !== undefined) {
      if (!Number.isFinite(n)) throw nonFiniteError(at, n)
      return n // a Number object as the number it holds — its `valueOf` read once
    }
    if (typeof v === 'bigint') return String(v)
    if (typeof v === 'object' && v !== null) {
      paths.set(v, at)
      if (kind !== undefined) kinds.set(v, kind)
    }
    return v
  })
  return json
}

/**
 * The kind of `v`, written under `key` of `holder` — the body itself (whose holder is `JSON.stringify`'s own
 * wrapper, of no kind) an entity of `schema`.
 */
function kindOf(
  kinds: WeakMap<object, WriteKind>,
  holder: unknown,
  key: string,
  at: string,
  v: unknown,
  schema: EntitySchema,
  index: MetadataIndex,
): WriteKind | undefined {
  const of = typeof holder === 'object' && holder !== null ? kinds.get(holder) : undefined
  return of === undefined ? { schema } : kindOfField(of, key, at, v, index)
}

/**
 * What an object or array of a write body holds: an entity whose fields the
 * schema types, or the items of a `Collection(…)` field of `type`.
 */
type WriteKind = { schema: EntitySchema } | { items: string }

/**
 * The kind of the value `v` written under `key` of a holder of `holder`'s kind
 * — `undefined` for a scalar — or an `InvalidArgumentError` where the schema
 * declares no such field, or the value's form does not fit its type.
 */
function kindOfField(
  holder: WriteKind,
  key: string,
  at: string,
  v: unknown,
  index: MetadataIndex,
): WriteKind | undefined {
  let type: string
  if ('items' in holder) {
    type = holder.items
  } else {
    const { schema } = holder
    if (!Object.hasOwn(schema.properties, key)) {
      // A reference written by its entity's URI — `<Navigation>@odata.bind` (docs 17.4.13.1.3) — is no field of
      // its own: a string beside a navigation the schema declares.
      if (isBind(schema, key) && typeof v === 'string' && v !== '') return undefined
      throw outsideSchema(schema, key, at)
    }
    type = (schema.properties[key] as { type: string }).type
  }
  // `JSON.stringify` writes a `Number`, `String` or `Boolean` object as the scalar it holds — after the replacer —
  // and a `JSON.rawJSON` as the number it carries.
  if (typeof v !== 'object' || v === null || isBoxedScalar(v) || isRawJson(v)) {
    // A scalar fits an `Edm.*` type or an enumeration; `null` fits any. A complex value or a collection wants an
    // object or array.
    if (v === null || type.startsWith('Edm.') || (!type.startsWith('Collection(') && isEnumType(index, type))) {
      return undefined
    }
    throw formMismatch(at, type, v)
  }
  const items = /^Collection\((.*)\)$/.exec(type)?.[1]
  if (items !== undefined) {
    if (!Array.isArray(v)) throw formMismatch(at, type, v)
    return { items }
  }
  if (type.startsWith('Edm.') || Array.isArray(v)) throw formMismatch(at, type, v)
  const inner = schemaOfRef(index, type)
  if (inner === undefined) {
    throw new InvalidArgumentError(`Cannot write field ${JSON.stringify(at)}: no schema for its type ${type}`, {
      argument: at,
    })
  }
  return { schema: inner }
}

/** The suffix of a reference written by its entity's URI (docs 17.4.13.1.3). */
const ODATA_BIND = '@odata.bind'

/** Whether `key` is `<navigation>@odata.bind` for a navigation `schema` declares. */
function isBind(schema: EntitySchema, key: string): boolean {
  if (!key.endsWith(ODATA_BIND) || schema.navigation === undefined) return false
  return Object.hasOwn(schema.navigation, key.slice(0, -ODATA_BIND.length))
}

/**
 * Whether `v` is a `Number`, `String` or `Boolean` object of any realm — what `JSON.stringify` unwraps. Told by
 * its internal slot alone: no `valueOf` of its own is called, so the serialization reads it once.
 */
function isBoxedScalar(v: object): boolean {
  const unboxers: ((this: unknown) => unknown)[] = [
    Number.prototype.valueOf,
    String.prototype.valueOf,
    Boolean.prototype.valueOf,
  ]
  for (const unbox of unboxers) {
    try {
      unbox.call(v) // throws for anything but that kind of object
      return true
    } catch {
      // not this kind
    }
  }
  return false
}

/** A field a write body carries and the schema does not declare — named for what it most likely is. */
function outsideSchema(schema: EntitySchema, key: string, at: string): InvalidArgumentError {
  const what =
    schema.navigation !== undefined && Object.hasOwn(schema.navigation, key)
      ? `a navigation an $expand brought, which is not written — drop it from the body (a reference is written as its ${JSON.stringify(`${key}${ODATA_BIND}`)}, or its _Key field)`
      : key.endsWith('_Expanded')
        ? 'the entity an $expand of a composite reference brought, which is not written — drop it from the body'
        : key.startsWith('odata.') || key.includes('@')
          ? 'a protocol annotation, no field — drop it from the body'
          : 'not a field of the entity in the schema — check the name, or refresh the schema if the base gained it'
  return new InvalidArgumentError(`Cannot write field ${JSON.stringify(at)}: ${what}`, { argument: at })
}

/** A write value whose form does not fit the type the schema declares for its field. */
function formMismatch(at: string, type: string, v: unknown): InvalidArgumentError {
  const got = Array.isArray(v) ? 'an array' : v === null ? 'null' : typeof v === 'object' ? 'an object' : typeof v
  return new InvalidArgumentError(`Cannot write field ${JSON.stringify(at)}: expected a value of ${type}, got ${got}`, {
    argument: at,
  })
}

/** The path of `key` under `holder` — `''` for the body itself (its holder is `JSON.stringify`'s own wrapper). */
function pathOf(paths: WeakMap<object, string>, holder: unknown, key: string): string {
  const parent = typeof holder === 'object' && holder !== null ? paths.get(holder) : undefined
  if (parent === undefined) return key
  if (Array.isArray(holder)) return `${parent}[${key}]`
  return parent === '' ? key : `${parent}.${key}`
}

function nonFiniteError(at: string, n: number): InvalidArgumentError {
  const where = at === '' ? 'the write body' : `field ${JSON.stringify(at)}`
  return new InvalidArgumentError(
    `Cannot write ${String(n)} in ${where}: JSON has no such number, and it would reach 1С as null`,
    { argument: at, received: n },
  )
}

/**
 * A write body already serialized by {@link serializeWriteBody} — what
 * `prepareWrite` hands the transport, so the body is checked before any
 * request of the write and serialized only once.
 *
 * @internal
 */
export class SerializedBody {
  constructor(readonly json: string | undefined) {}
}

/** Type guard for the grouped ValueStorage read form `{ contentType, base64Data }`. */
function isValueStorageObject(v: unknown): v is { contentType: string; base64Data: string } {
  if (typeof v !== 'object' || v === null || serializesItself(v)) return false
  const o = v as Record<string, unknown>
  return typeof o.contentType === 'string' && typeof o.base64Data === 'string'
}

/** Whether `v` has a `toJSON` (own or inherited) — `JSON.stringify` sends what it returns, not `v`'s fields. */
function serializesItself(v: object): boolean {
  return typeof (v as { toJSON?: unknown }).toJSON === 'function'
}

/**
 * A write body's fields in wire form, by the types `schema` declares (`edm.ts`
 * `writeScalar`): a date-time from a `OneCDateTime`, its wire text or a `Date`
 * (its clock in `tz`), `null` → the empty date; an `Edm.Int64` from a safe
 * integer, a `bigint` or a decimal string → its decimal string; the other
 * integer types → a JSON number; a fractional value from a number or a decimal
 * string, sent as written; a GUID, a boolean, a string checked as such; a
 * composite-type field's value as a string, by the type the same body names in
 * `<P>_Type` (`edm.ts` `writeCompositeScalar`, #389). A value of another kind is an `InvalidArgumentError` whose `argument` is its path —
 * before any request. Recursive into tabular rows (`Collection(<ns>.Row)`),
 * collections of `Edm.*` and complex values.
 *
 * A field the schema does not declare goes as given — `serializeWriteBody`
 * refuses it by name. A ValueStorage's base goes as given for
 * {@link splitValueStorages}. A body (or row) that serializes itself (`toJSON`)
 * goes as it serializes — its own fields are not what is sent — and
 * `serializeWriteBody` checks what its `toJSON` returns. `undefined` fields are
 * left out.
 *
 * @internal
 */
export function transformToWire(
  given: Record<string, unknown>,
  schema: EntitySchema,
  tz: string,
  metadataIndex: MetadataIndex,
  at = '',
  key = '',
): Record<string, unknown> {
  // A body (or row) that serializes itself is what its `toJSON(key)` returns — as `JSON.stringify` calls it:
  // read once, here, with the key it sits under; the result is not asked again.
  return objectToWire(viaToJSON(given, key), schema, tz, metadataIndex, at) as Record<string, unknown>
}

/**
 * `transformToWire` of a value whose `toJSON` is already resolved: an object
 * — not an array — written field by field; anything else (`undefined`, `null`, a
 * scalar a `toJSON` returned) as it is, for the serialization to take.
 */
function objectToWire(
  body: unknown,
  schema: EntitySchema,
  tz: string,
  metadataIndex: MetadataIndex,
  at: string,
): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body
  // Every key of the body is written as the payload's own field — `__proto__` included (a row read back
  // carries it as one; plain assignment would swap the payload's prototype for it and drop the field).
  const out: Record<string, unknown> = {}
  const storages = new Set(schema.valueStorages ?? [])
  const entries = Object.entries(body)
  // The fields as they were read once — a composite's `<P>_Type` dispatched by is the one sent.
  const sent = new Map<string, unknown>(entries)
  for (const [name, given] of entries) {
    // No JSON carries a function or a symbol — its own `toJSON`, already called, among them.
    if (typeof given === 'function' || typeof given === 'symbol') continue
    const path = at === '' ? name : `${at}.${name}`
    const propType = Object.hasOwn(schema.properties, name) ? schema.properties[name]?.type : undefined
    // Outside the schema, or a storage's base (its grouped form is `splitValueStorages`'): as given.
    if (propType === undefined || (storages.has(name) && given !== null && typeof given === 'object')) {
      if (given !== undefined) setOwn(out, name, given)
      continue
    }
    // A composite-type field: its value as a string, by the type the same body names in `<P>_Type` (#389).
    if (isCompositeReference(schema, name)) {
      const composite = compositeToWire(sent, name, given, schema, tz, metadataIndex, path)
      if (composite !== undefined) setOwn(out, name, composite)
      continue
    }
    // A field a `toJSON` resolves to `undefined` is left out, as `JSON.stringify` leaves it.
    const v = resolveField(given, propType, name)
    if (v === undefined) continue
    setOwn(out, name, valueToWire(v, propType, tz, metadataIndex, path))
  }
  return out
}

/**
 * The wire form of the composite-type field `name` of `body` (#389): its
 * value — a `OneCDateTime` or `Date` as itself, anything else through its
 * `toJSON` as the serialization would see it — as a string, by the type the
 * body names in `<name>_Type` (`edm.ts` `writeCompositeScalar`). Only the
 * `<name>_Type` the body sends counts — its own enumerable field, a string,
 * as `sent` captured it once — so the type the value is written by is the
 * type sent. A reference of an entity type the index holds takes its GUID; the
 * text must fit the field's `maxLength`. `undefined` where the value resolves
 * to none — left out.
 */
function compositeToWire(
  sent: ReadonlyMap<string, unknown>,
  name: string,
  given: unknown,
  schema: EntitySchema,
  tz: string,
  index: MetadataIndex,
  at: string,
): string | null | undefined {
  const typeKey = `${name}_Type`
  const type = sent.get(typeKey)
  const named = typeof type === 'string' ? type : undefined
  const v = OneCDateTime.isOneCDateTime(given) || isDate(given) ? given : viaToJSON(given, name)
  if (v === undefined) return undefined
  if (named !== undefined && typeof v === 'string' && typeNameOfRef(index, named) !== undefined && !GUID_RE.test(v)) {
    throw new InvalidArgumentError(
      `Cannot write field ${JSON.stringify(at)}: ${typeKey} names the reference type ${named}, which takes a GUID in the 8-4-4-4-12 form`,
      { argument: at, received: v },
    )
  }
  const text = writeCompositeScalar(v, named, tz, at, typeKey)
  // The text sent is what the EDMX's length bounds — a typed value's included (`true` is four characters).
  const max = schema.properties[name]?.maxLength
  if (typeof text === 'string' && max !== undefined && text.length > max) {
    throw new InvalidArgumentError(
      `Cannot write field ${JSON.stringify(at)}: its text ${JSON.stringify(text.slice(0, 50))} is longer than the ${max} characters the schema allows`,
      { argument: at, received: v },
    )
  }
  return text
}

/**
 * A value of `type` under `key` as the serialization would see it: what its
 * `toJSON(key)` returns, the property read once — save a date-time field's own
 * forms (`OneCDateTime`, `Date`), which `writeScalar` takes as such.
 */
function resolveField(given: unknown, type: string, key: string): unknown {
  if (type === 'Edm.DateTime' && (OneCDateTime.isOneCDateTime(given) || isDate(given))) return given
  return viaToJSON(given, key)
}

/** What `JSON.stringify` writes for `v` under `key` before a replacer: its `toJSON(key)`, read once, where it has one. */
function viaToJSON(v: unknown, key: string): unknown {
  if (typeof v !== 'object' || v === null) return v
  const toJSON: unknown = (v as { toJSON?: unknown }).toJSON
  return typeof toJSON === 'function' ? toJSON.call(v, key) : v
}

/** One value of the declared type `type` in wire form, its `toJSON` resolved — `transformToWire`'s rule for one field. */
function valueToWire(v: unknown, type: string, tz: string, index: MetadataIndex, at: string): unknown {
  const item = /^Collection\((.*)\)$/.exec(type)?.[1]
  if (item !== undefined) {
    // Not an array: as given, for `serializeWriteBody` to refuse by its form.
    if (!Array.isArray(v)) return v
    // An item's `toJSON` takes its index as its key, as `JSON.stringify` gives it; one resolving to `undefined`
    // is written `null`, as there.
    return v.map((el, i) => {
      const r = resolveField(el, item, String(i))
      return r === undefined ? null : valueToWire(r, item, tz, index, `${at}[${i}]`)
    })
  }
  if (type.startsWith('Edm.')) return writeScalar(v, type, tz, at)
  // An enumeration's value is its member's name.
  if (isEnumType(index, type)) return writeScalar(v, 'Edm.String', tz, at)
  const inner = schemaOfRef(index, type)
  // A row or complex value: an object of its type. Anything else goes as given, for the serializer to refuse.
  if (inner === undefined) return v
  return objectToWire(v, inner, tz, index, at)
}

/**
 * Write every grouped ValueStorage of a write body back as the wire halves 1С
 * edits a storage through (#293) — of the body and of its tabular rows and
 * nested ComplexTypes, as `schema` and `metadataIndex` declare them — so the
 * read form (`parser.ts` `mapEntity`) is a valid write form
 * (a storage is no date):
 * - `{ contentType, base64Data }` → `<base>_Type` + `<base>_Base64Data`;
 * - `null` → `<base>_Base64Data: null`, `<base>_Type` left out — 1С edits a
 *   storage through `_Base64Data` alone, and its docs name no form for
 *   clearing one;
 * - a half the payload sets itself (not `undefined`) wins over `<base>`, the
 *   other half taken from `<base>`: a row read back with new bytes written
 *   into `<base>_Base64Data` keeps them, not the stale `<base>` beside them;
 * - anything else under `<base>` is left as it came.
 * A body, row or value with a `toJSON` serializes itself and is sent as it
 * serializes — nothing in it is split; any other is split over its own
 * enumerable fields (what `JSON.stringify` sends), each read once. An object
 * nothing changes in is returned as it came; a changed one is a plain object.
 *
 * @internal
 */
export function splitValueStorages(
  body: Record<string, unknown>,
  schema: EntitySchema,
  metadataIndex: MetadataIndex,
): Record<string, unknown> {
  if (!carriesStorage(schema, metadataIndex)) return body
  // A body that serializes itself (`toJSON`, read once) goes as it serializes: nothing in it is split. Any other is
  // split over its own enumerable fields — what `JSON.stringify` sends — each read once.
  if (serializesItself(body)) return body
  const fields = new Map(Object.entries(body))
  let changed = false
  for (const [name, v] of fields) {
    const propType = Object.hasOwn(schema.properties, name) ? schema.properties[name]?.type : undefined
    if (propType === undefined || propType.startsWith('Edm.')) continue
    const inner = schemaOfRef(metadataIndex, propType)
    if (inner === undefined || !carriesStorage(inner, metadataIndex)) continue
    if (Array.isArray(v) && propType.startsWith('Collection(')) {
      let rowsChanged = false
      const rows = v.map((row) => {
        if (typeof row !== 'object' || row === null || Array.isArray(row)) return row
        const next = splitValueStorages(row as Record<string, unknown>, inner, metadataIndex)
        if (next !== row) rowsChanged = true
        return next
      })
      if (rowsChanged) {
        fields.set(name, rows)
        changed = true
      }
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v) && !propType.startsWith('Collection(')) {
      const next = splitValueStorages(v as Record<string, unknown>, inner, metadataIndex)
      if (next !== v) {
        fields.set(name, next)
        changed = true
      }
    }
  }
  for (const base of schema.valueStorages ?? []) {
    if (!fields.has(base)) continue
    const grouped = fields.get(base)
    if (grouped !== null && !isValueStorageObject(grouped)) continue
    const b64Key = `${base}_Base64Data`
    const typeKey = `${base}_Type`
    const b64 = fields.get(b64Key) !== undefined ? fields.get(b64Key) : grouped === null ? null : grouped.base64Data
    const type =
      fields.get(typeKey) !== undefined ? fields.get(typeKey) : grouped === null ? undefined : grouped.contentType
    fields.delete(base)
    fields.set(b64Key, b64)
    if (type !== undefined) fields.set(typeKey, type)
    else fields.delete(typeKey)
    changed = true
  }
  if (!changed) return body
  // Fields are written as own keys (`setOwn`) — `__proto__` included.
  const out: Record<string, unknown> = {}
  for (const [k, v] of fields) setOwn(out, k, v)
  return out
}

/**
 * Whether an entity of `schema` can carry a ValueStorage — its own, or one of
 * a tabular row or nested ComplexType it declares, at any depth.
 */
function carriesStorage(schema: EntitySchema, metadataIndex: MetadataIndex, seen = new Set<EntitySchema>()): boolean {
  if ((schema.valueStorages ?? []).length > 0) return true
  if (seen.has(schema)) return false
  seen.add(schema)
  for (const prop of Object.values(schema.properties)) {
    if (prop.type.startsWith('Edm.')) continue
    const inner = schemaOfRef(metadataIndex, prop.type)
    if (inner !== undefined && carriesStorage(inner, metadataIndex, seen)) return true
  }
  return false
}
