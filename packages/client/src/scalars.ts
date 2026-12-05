// packages/client/src/scalars.ts
//
// The scalar checks every layer shares — the type contract (`edm.ts`), the URL builder, the filter DSL — kept
// below all of them, with no import of their own.

/** A GUID in the 8-4-4-4-12 hex form — the only string key 1С entities take (`Ref_Key`). @internal */
export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The time value of a `Date` — any realm's (`node:vm`), read by
 * `Date.prototype.getTime` itself, so a subclass overriding `getTime` cannot
 * move it — or `undefined` for anything that is not a `Date`.
 *
 * @internal
 */
export function dateTime(v: unknown): number | undefined {
  // Only an object can be a Date: no exception thrown and caught per primitive.
  if (typeof v !== 'object' || v === null) return undefined
  try {
    return Date.prototype.getTime.call(v)
  } catch {
    return undefined
  }
}

/**
 * Whether `v` is to be written as a date: a `Date` of any realm (`node:vm`),
 * where `instanceof Date` answers `false` for another realm's — or anything
 * `instanceof Date` (a `Proxy` over a `Date`), which `formatInZone` then
 * refuses with an `InvalidArgumentError` rather than let it pass as an object.
 *
 * @internal
 */
export function isDate(v: unknown): v is Date {
  return v instanceof Date || dateTime(v) !== undefined
}
