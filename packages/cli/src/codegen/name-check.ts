import type { EdmxModel } from '@1c-odata/metadata'

/** A 1С identifier: a letter or `_`, then letters, digits and `_` — every name 1С puts in its `$metadata`. */
const IDENTIFIER = /^[\p{L}_][\p{L}\p{N}_]*$/u

/** A dotted name — `StandardODATA`, `Edm.Guid`, `StandardODATA.Catalog_Валюты` — each part an identifier. */
function isDotted(name: string): boolean {
  return name.split('.').every((part) => IDENTIFIER.test(part))
}

/** A type reference: a dotted name, or `Collection(<dotted name>)`. */
function isTypeRef(ref: string): boolean {
  const inner = ref.startsWith('Collection(') && ref.endsWith(')') ? ref.slice('Collection('.length, -1) : ref
  return isDotted(inner)
}

/**
 * Refuse a model whose names are not 1С identifiers, before anything is emitted (#338). Codegen puts the names of
 * `$metadata` into the paths of the files it writes (`<kind>/<Name>.ts`) and into TypeScript source (interface,
 * property and import names), as they are: `Catalog_../../x` would write outside the output directory, a quote or a
 * brace in a property name would become code compiled into the consumer's app. 1С never sends such a name — its
 * identifiers are letters, digits and `_` — so one only comes from a `$metadata` that is not 1С's (a tampered reply
 * over `http://`, a compromised server). Every name and type reference the model holds is checked, the namespace as
 * dotted parts; the error names each offender and where it stands.
 */
export function assertIdentifierNames(model: EdmxModel): void {
  const bad: string[] = []
  const name = (where: string, value: string): void => {
    if (!IDENTIFIER.test(value)) bad.push(`${where} ${JSON.stringify(value)}`)
  }
  const typeRef = (where: string, value: string | undefined): void => {
    if (value !== undefined && !isTypeRef(value)) bad.push(`${where} ${JSON.stringify(value)}`)
  }
  if (!isDotted(model.schemaNamespace)) bad.push(`Schema Namespace ${JSON.stringify(model.schemaNamespace)}`)
  for (const e of model.entityTypes) {
    name('EntityType', e.name)
    for (const k of e.key) name(`EntityType ${e.name}: Key PropertyRef`, k)
    for (const p of e.properties) {
      name(`EntityType ${e.name}: Property`, p.name)
      typeRef(`EntityType ${e.name}.${p.name}: Type`, p.type)
    }
    for (const np of e.navigationProperties) {
      name(`EntityType ${e.name}: NavigationProperty`, np.name)
      typeRef(`EntityType ${e.name}.${np.name}: target type`, np.resolvedTargetType)
    }
  }
  for (const c of model.complexTypes) {
    name('ComplexType', c.name)
    for (const p of c.properties) {
      name(`ComplexType ${c.name}: Property`, p.name)
      typeRef(`ComplexType ${c.name}.${p.name}: Type`, p.type)
    }
  }
  for (const en of model.enumTypes) {
    name('EnumType', en.name)
    typeRef(`EnumType ${en.name}: UnderlyingType`, en.underlyingType)
    for (const m of en.members) name(`EnumType ${en.name}: Member`, m.name)
  }
  for (const a of model.associations) {
    for (const end of a.ends) typeRef(`Association ${a.name}: End Type`, end.type)
  }
  for (const s of model.entityContainer.entitySets) {
    name('EntitySet', s.name)
    typeRef(`EntitySet ${s.name}: EntityType`, s.entityType)
  }
  for (const fi of model.entityContainer.functionImports) {
    name('FunctionImport', fi.name)
    typeRef(`FunctionImport ${fi.name}: ReturnType`, fi.returnType)
    typeRef(`FunctionImport ${fi.name}: EntitySetPath`, fi.entitySetPath)
    for (const p of fi.parameters) {
      name(`FunctionImport ${fi.name}: Parameter`, p.name)
      typeRef(`FunctionImport ${fi.name}.${p.name}: Type`, p.type)
    }
  }
  if (bad.length === 0) return
  const shown = bad.slice(0, 10).map((b) => `  - ${b}`)
  const more = bad.length > shown.length ? [`  … and ${bad.length - shown.length} more`] : []
  throw new Error(
    [
      `$metadata holds ${bad.length} name(s) that are not 1С identifiers (letters, digits, _) — refusing to generate, nothing written:`,
      ...shown,
      ...more,
    ].join('\n'),
  )
}
