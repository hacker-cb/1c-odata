import { createHash } from 'node:crypto'
import { setOwn } from '../own-key.js'
import type { MetadataIndex } from '../validate.js'

/**
 * The version of the `MetadataIndex` format — what `buildMetadataIndex`
 * writes. It goes into every fingerprint and into every value a
 * `SchemaStore` holds: a library that builds the index differently bumps
 * it, so an old fingerprint never equals a new one by accident and an old
 * stored schema reads as a miss.
 *
 * 2 (0.14): the index holds no `shape` — the data shape is the client's.
 * 3 (0.14): a `_Turnover` row's correspondence (`BalancedAccount`, `<X>Balanced`) is a navigation.
 * 4 (0.14): an EntityType's schema carries its `<Key>` (`EntitySchema.key`).
 */
export const INDEX_FORMAT_VERSION = 4

/**
 * The fingerprint of a schema: SHA-256 (lower-case hex, 64 characters) of
 * the canonical JSON — object keys sorted, arrays in order — of the index's
 * schema parts, the index format version written before it.
 *
 * - `index` covers `schemaNamespace`, `schemas`, `entitySetToType`, `enums`
 *   and `functions` — the whole index.
 * - `sets` has one entry per entity set: the set's name, its type's name, that
 *   type's schema and the set's virtual tables (`functions`). It changes where
 *   that set's own reading changes; a complex type or a navigation target the
 *   set reaches is not in it — `index` covers those.
 *
 * Fingerprints compare within one index format version only
 * (`INDEX_FORMAT_VERSION`): a library that builds the index differently gives
 * the same base another fingerprint. Record the one a read ran under to tell
 * later which schema it was.
 *
 * @public
 */
export interface SchemaFingerprint {
  readonly index: string
  readonly sets: Readonly<Record<string, string>>
}

const computed = new WeakMap<MetadataIndex, SchemaFingerprint>()

/**
 * The {@link SchemaFingerprint} of an index — computed once per index object
 * and kept: an index changed after its first fingerprint keeps the old one.
 *
 * Not semver-stable: reached through `@1c-odata/client/internal`.
 */
export function schemaFingerprint(index: MetadataIndex): SchemaFingerprint {
  const known = computed.get(index)
  if (known !== undefined) return known
  const sets: Record<string, string> = Object.create(null)
  for (const [set, type] of Object.entries(index.entitySetToType)) {
    const schema = Object.hasOwn(index.schemas, type) ? index.schemas[type] : null
    const functions = index.functions !== undefined && Object.hasOwn(index.functions, set) ? index.functions[set] : null
    setOwn(sets, set, digest({ set, type, schema, functions }))
  }
  const fingerprint: SchemaFingerprint = Object.freeze({
    index: digest({
      schemaNamespace: index.schemaNamespace,
      schemas: index.schemas,
      entitySetToType: index.entitySetToType,
      enums: index.enums ?? null,
      functions: index.functions ?? null,
    }),
    sets: Object.freeze(sets),
  })
  computed.set(index, fingerprint)
  return fingerprint
}

function digest(value: unknown): string {
  return createHash('sha256').update(`1c-odata-index/${INDEX_FORMAT_VERSION}\n`).update(canonical(value)).digest('hex')
}

/** JSON with every object's keys sorted — one text for one value, whatever order its keys were written in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}
