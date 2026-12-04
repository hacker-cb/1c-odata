import { type EdmxModel, MetadataError } from '@1c-odata/metadata'

/**
 * A 1С identifier, as TypeScript takes it too: a letter or `_`, then letters, digits and `_` — every name 1С puts in
 * its `$metadata`. Unicode's identifier classes rather than `\p{L}` / `\p{N}`, which hold `²` or `①` a TS identifier
 * does not; never `__proto__`, which an object literal (`enums.ts`) takes for its prototype.
 */
const IDENTIFIER = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u

function isIdentifier(name: string): boolean {
  return IDENTIFIER.test(name) && name !== '__proto__'
}

/**
 * Names a type of the model cannot take, being declared (`export interface <name>`, `export const <name>`) and
 * imported under it (#344): what TypeScript refuses there — reserved and strict-mode reserved words, `eval` and
 * `arguments` (an ES module is strict), the built-in type names — and the names generated files use for something
 * else, which such a type would shadow or clash with: `Date` (an `Edm.DateTime` in `dateMode: 'date'`), `Guid`,
 * `Entity`, `ValueStorage` (imported from `@1c-odata/client`), `Functions` and `Promise` (`function-imports.ts`). Checked on entity,
 * complex and enum type names and on every reference that goes into an import as one name.
 */
const RESERVED = new Set(
  (
    'break case catch class const continue debugger default delete do else enum export extends false finally for ' +
    'function if import in instanceof new null return super switch this throw true try typeof var void while with ' +
    'implements interface let package private protected public static yield await eval arguments ' +
    'type namespace module declare abstract as asserts infer is keyof readonly require global satisfies ' +
    'any bigint boolean never number object string symbol unknown undefined ' +
    'Date Guid Entity ValueStorage Functions Promise'
  ).split(' '),
)

/** A dotted name — `StandardODATA`, `Edm.Guid`, `StandardODATA.Catalog_Валюты` — each part an identifier. */
function isDotted(name: string): boolean {
  return name.split('.').every(isIdentifier)
}

/** A type reference where a collection may stand: a dotted name, or `Collection(<dotted name>)`. */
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
 * dotted parts; the `MetadataError` names the offenders (the first ten) and where each stands.
 */
export function assertIdentifierNames(model: EdmxModel): void {
  const bad: string[] = []
  // Names in `where` go quoted too: one that failed its own check may hold a newline.
  const q = JSON.stringify
  const name = (where: string, value: string): void => {
    if (!isIdentifier(value)) bad.push(`${where} ${q(value)}`)
  }
  const ns = `${model.schemaNamespace}.`
  const cannotTake = (where: string, value: string): void => {
    bad.push(`${where} ${q(value)} (a name a generated type cannot take)`)
  }
  // A property's, a parameter's, a return type: a model type it names goes into an import under its local name.
  const typeRef = (where: string, value: string | undefined): void => {
    if (value === undefined) return
    if (!isTypeRef(value)) {
      bad.push(`${where} ${q(value)}`)
      return
    }
    const inner = value.startsWith('Collection(') ? value.slice('Collection('.length, -1) : value
    if (!inner.startsWith(ns)) return
    // A model type goes into an import under its local name: one identifier (`StandardODATA.Foo.Bar` is not one).
    const local = inner.slice(ns.length)
    if (RESERVED.has(local)) cannotTake(where, value)
    else if (!isIdentifier(local)) bad.push(`${where} ${q(value)}`)
  }
  // A single type — a navigation's target, an association end, a set's type — goes into an import as one name, the
  // schema's own namespace stripped: an identifier, or one in that namespace.
  const singleType = (where: string, value: string | undefined): void => {
    if (value === undefined) return
    const local = value.startsWith(ns) ? value.slice(ns.length) : value
    if (RESERVED.has(local)) cannotTake(where, value)
    else if (!isIdentifier(local)) bad.push(`${where} ${q(value)}`)
  }
  // A set's name — `EntitySetPath` — is a key of the index, never declared: an identifier, or one in that namespace.
  const setRef = (where: string, value: string | undefined): void => {
    if (value === undefined) return
    if (!isIdentifier(value.startsWith(ns) ? value.slice(ns.length) : value)) bad.push(`${where} ${q(value)}`)
  }
  if (!isDotted(model.schemaNamespace)) bad.push(`Schema Namespace ${q(model.schemaNamespace)}`)
  const declaration = (where: string, value: string): void => {
    if (RESERVED.has(value)) cannotTake(where, value)
    else name(where, value)
  }
  for (const e of model.entityTypes) {
    declaration('EntityType', e.name)
    for (const k of e.key) name(`EntityType ${q(e.name)}: Key PropertyRef`, k)
    for (const p of e.properties) {
      name(`EntityType ${q(e.name)}: Property`, p.name)
      typeRef(`EntityType ${q(e.name)} Property ${q(p.name)}: Type`, p.type)
    }
    for (const np of e.navigationProperties) {
      name(`EntityType ${q(e.name)}: NavigationProperty`, np.name)
      singleType(`EntityType ${q(e.name)} NavigationProperty ${q(np.name)}: target type`, np.resolvedTargetType)
    }
  }
  for (const c of model.complexTypes) {
    declaration('ComplexType', c.name)
    for (const p of c.properties) {
      name(`ComplexType ${q(c.name)}: Property`, p.name)
      typeRef(`ComplexType ${q(c.name)} Property ${q(p.name)}: Type`, p.type)
    }
  }
  for (const en of model.enumTypes) {
    declaration('EnumType', en.name)
    typeRef(`EnumType ${q(en.name)}: UnderlyingType`, en.underlyingType)
    for (const m of en.members) name(`EnumType ${q(en.name)}: Member`, m.name)
  }
  for (const a of model.associations) {
    for (const end of a.ends) singleType(`Association ${q(a.name)}: End Type`, end.type)
  }
  for (const s of model.entityContainer.entitySets) {
    name('EntitySet', s.name)
    singleType(`EntitySet ${q(s.name)}: EntityType`, s.entityType)
  }
  for (const fi of model.entityContainer.functionImports) {
    name('FunctionImport', fi.name)
    typeRef(`FunctionImport ${q(fi.name)}: ReturnType`, fi.returnType)
    setRef(`FunctionImport ${q(fi.name)}: EntitySetPath`, fi.entitySetPath)
    for (const p of fi.parameters) {
      name(`FunctionImport ${q(fi.name)}: Parameter`, p.name)
      const where = `FunctionImport ${q(fi.name)} Parameter ${q(p.name)}: Type`
      // 1С types a bound function's `bindingParameter` with the set it binds to — a set's name, never declared.
      if (p.name === 'bindingParameter') setRef(where, p.type.replace(/^Collection\((.*)\)$/, '$1'))
      else typeRef(where, p.type)
    }
  }
  if (bad.length === 0) return
  const shown = bad.slice(0, 10).map((b) => `  - ${b}`)
  const more = bad.length > shown.length ? [`  … and ${bad.length - shown.length} more`] : []
  throw new MetadataError(
    [
      `$metadata holds ${bad.length} name(s) that are not 1С identifiers (letters, digits, _) — refusing to generate:`,
      ...shown,
      ...more,
    ].join('\n'),
  )
}
