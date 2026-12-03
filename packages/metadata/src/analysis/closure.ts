import type { EdmxFunctionImport, EdmxModel } from '../parser/ast.js'
import { findHeaderByPrefix } from './tabular-parts.js'

export interface ClosureAddition {
  kind: 'entity' | 'complex' | 'function'
  name: string
  /** Human-readable reason — e.g. `"Catalog_X.Контрагент"` or `"tabular of Document_РТУ"`. */
  reason: string
}

export interface ClosureResult {
  entities: Set<string>
  complexTypes: Set<string>
  functionImports: EdmxFunctionImport[]
  /**
   * Direct seed-matched names (subset of `entities`). When no filter was
   * applied (`include` undefined or empty), `seed.size === model.entityTypes.length`;
   * the closure walk uses that equality as a sentinel (see the `noFilter`
   * check in `computeClosure`) to also include orphan ComplexTypes.
   */
  seed: Set<string>
  /** Added via closure (entities ∪ complexTypes minus seed). */
  additions: ClosureAddition[]
}

/**
 * Compute transitive closure of `seed` filter. Walks NavProp targets,
 * tabular children, _RecordType companions, ComplexTypes referenced via
 * Property.type / Collection(<T>), FunctionImports bound to kept
 * EntitySets and their return-type ComplexTypes — whose own properties are
 * walked in turn. Iterates to fixed point.
 */
export function computeClosure(model: EdmxModel, filter: (name: string) => boolean): ClosureResult {
  const entityByName = new Map(model.entityTypes.map((e) => [e.name, e]))
  const complexByName = new Map(model.complexTypes.map((c) => [c.name, c]))
  const fisByEntitySet = new Map<string, EdmxFunctionImport[]>()
  for (const fi of model.entityContainer.functionImports) {
    const k = fi.entitySetPath ?? ''
    const list = fisByEntitySet.get(k) ?? []
    list.push(fi)
    fisByEntitySet.set(k, list)
  }

  const entities = new Set<string>()
  const complexTypes = new Set<string>()
  const seed = new Set<string>()
  const additions: ClosureAddition[] = []

  for (const e of model.entityTypes) {
    if (filter(e.name)) {
      entities.add(e.name)
      seed.add(e.name)
    }
  }

  const stripPrefix = (t: string): string | null => {
    const prefix = `${model.schemaNamespace}.`
    if (t.startsWith(prefix)) return t.slice(prefix.length)
    return null
  }
  const innerOfCollection = (t: string): string => {
    const m = /^Collection\((.+)\)$/.exec(t)
    return m?.[1] ?? t
  }
  /**
   * Keep the type `typeRef` names (`<ns>.T` or `Collection(<ns>.T)`) — an EntityType unless `complexOnly`, or a
   * ComplexType — recording why; true where it was not kept yet. The one rule every walk below pulls a type by.
   */
  const pull = (typeRef: string, reason: string, complexOnly = false): boolean => {
    const inner = stripPrefix(innerOfCollection(typeRef))
    if (inner === null) return false
    let added = false
    if (!complexOnly && entityByName.has(inner) && !entities.has(inner)) {
      entities.add(inner)
      additions.push({ kind: 'entity', name: inner, reason })
      added = true
    }
    if (complexByName.has(inner) && !complexTypes.has(inner)) {
      complexTypes.add(inner)
      additions.push({ kind: 'complex', name: inner, reason })
      added = true
    }
    return added
  }
  // Kept entities whose bound FIs' return types were walked — each set's FIs are walked once
  const fisWalked = new Set<string>()

  let changed = true
  while (changed) {
    changed = false

    for (const eName of [...entities]) {
      const e = entityByName.get(eName)
      if (!e) continue

      for (const np of e.navigationProperties) {
        if (!np.resolvedTargetType) continue
        const target = stripPrefix(np.resolvedTargetType)
        if (target === null) continue
        if (!entities.has(target) && entityByName.has(target)) {
          entities.add(target)
          additions.push({ kind: 'entity', name: target, reason: `${eName}.${np.name}` })
          changed = true
        }
      }

      for (const p of e.properties) {
        if (pull(p.type, `${eName}.${p.name}`)) changed = true
      }
    }

    // Tabular children + _RecordType companions
    for (const e of model.entityTypes) {
      if (entities.has(e.name)) continue
      if (e.name.endsWith('_RecordType')) {
        const parent = e.name.slice(0, -'_RecordType'.length)
        if (entities.has(parent)) {
          entities.add(e.name)
          additions.push({ kind: 'entity', name: e.name, reason: `_RecordType companion of ${parent}` })
          changed = true
          continue
        }
      }
      if (e.key.length > 1) {
        const candidate = findHeaderByPrefix(e.name, (c) => (entities.has(c) ? entityByName.get(c) : undefined))
        if (candidate !== undefined) {
          entities.add(e.name)
          additions.push({ kind: 'entity', name: e.name, reason: `tabular of ${candidate}` })
          changed = true
        }
      }
    }

    // Return types of the FIs bound to kept EntitySets — inside the fixed point, so the ComplexType a function
    // returns (`…_ExtDimensions`) has its own properties walked below (`PointInTime`, #317)
    for (const eName of [...entities]) {
      if (fisWalked.has(eName)) continue
      fisWalked.add(eName)
      for (const fi of fisByEntitySet.get(eName) ?? []) {
        if (fi.returnType && pull(fi.returnType, `${eName}.${fi.name} return type`, true)) changed = true
      }
    }

    // ComplexType property walk
    for (const cName of [...complexTypes]) {
      const ct = complexByName.get(cName)
      if (!ct) continue
      for (const p of ct.properties) {
        if (pull(p.type, `${cName}.${p.name}`)) changed = true
      }
    }
  }

  // FIs bound to kept EntitySets — their return types were walked in the loop above
  const functionImports: EdmxFunctionImport[] = []
  for (const eName of entities) functionImports.push(...(fisByEntitySet.get(eName) ?? []))

  // When no filter is active (all entities seeded, or no entities at all), include every
  // ComplexType — "orphan" types not reachable via property/FI walks must still be emitted
  // because the user expects the full schema output.
  const noFilter = model.entityTypes.length === 0 || seed.size === model.entityTypes.length
  if (noFilter) {
    for (const [name] of complexByName) {
      if (!complexTypes.has(name)) {
        complexTypes.add(name)
        // Not an "addition" — it's always been part of the full model; no reason entry needed.
      }
    }
  }

  return { entities, complexTypes, functionImports, seed, additions }
}
