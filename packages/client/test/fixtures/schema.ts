// A small EDMX for tests — 0.14 reads and writes every value by the schema, so a test client needs one.
// Shared by every client test: describe only the types a test touches, build the index with the library's own
// `buildMetadataIndex` (the path a live `$metadata` takes), and get a client on it.

import {
  BasicAuth,
  buildMetadataIndex,
  type MetadataIndex,
  ODataV3Client,
  type ODataV3ClientOptions,
} from '@1c-odata/client'

/** The schema namespace of every test EDMX — 1С's own. */
export const TEST_NS = 'StandardODATA'

/** A property: its `Edm.*` / `<ns>.T` / `Collection(…)` type, or the type with its facets. */
export type PropSpec = string | { type: string; nullable?: boolean; maxLength?: number }

/**
 * An entity or complex type: its properties, and (entities only) navigations — name → target type — and the
 * `<Key>` (entities only): by default `['Ref_Key']` where the type has a `Ref_Key`, as 1С declares an object's,
 * else none; `[]` declares none.
 */
export interface TypeSpec {
  properties: Record<string, PropSpec>
  navigation?: Record<string, string>
  key?: readonly string[]
}

/**
 * What a test EDMX declares. A type is written with a bare local name; a property type naming another type of
 * the spec may be written bare too (`'Catalog_X_Товары_RowType'`, `'Collection(Catalog_X_Товары_RowType)'`) —
 * the namespace is added.
 */
export interface SchemaSpec {
  /** Entity types that are entity sets of the same name — properties, or the full {@link TypeSpec}. */
  sets?: Record<string, Record<string, PropSpec> | TypeSpec>
  /** Entity types with no set — a virtual table's rows (`<Register>_Balance`), and the like. */
  entities?: Record<string, Record<string, PropSpec> | TypeSpec>
  /** Complex types — a tabular part's rows (`<Doc>_<Part>_RowType`), `TypeDescription`, … */
  complex?: Record<string, Record<string, PropSpec>>
  /** Read functions bound to a set — `set → function → row type` (a virtual table, #300). */
  functions?: Record<string, Record<string, string>>
}

function typeSpec(t: Record<string, PropSpec> | TypeSpec): TypeSpec {
  return typeof (t as TypeSpec).properties === 'object' && (t as TypeSpec).properties !== null
    ? (t as TypeSpec)
    : { properties: t as Record<string, PropSpec> }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

/** `type` with the namespace added to a bare local type name — `Edm.*` left as it is. */
function qualify(type: string): string {
  const coll = /^Collection\((.*)\)$/.exec(type)
  if (coll !== null) return `Collection(${qualify(coll[1] as string)})`
  return type.startsWith('Edm.') || type.includes('.') ? type : `${TEST_NS}.${type}`
}

function properties(props: Record<string, PropSpec>): string {
  return Object.entries(props)
    .map(([name, p]) => {
      const { type, nullable = true, maxLength } = typeof p === 'string' ? { type: p } : p
      const len = maxLength !== undefined ? ` MaxLength="${maxLength}"` : ''
      return `<Property Name="${esc(name)}" Type="${esc(qualify(type))}" Nullable="${nullable}"${len}/>`
    })
    .join('')
}

/** The EDMX text of `spec` — a whole `$metadata` document `buildMetadataIndex` reads. */
export function testEdmx(spec: SchemaSpec): string {
  const parts: string[] = []
  const associations: string[] = []
  const entity = (name: string, t: TypeSpec): void => {
    const navs = Object.entries(t.navigation ?? {}).map(([nav, target]) => {
      const assoc = `${name}_${nav}`
      associations.push(
        `<Association Name="${esc(assoc)}"><End Role="Begin" Type="${esc(qualify(name))}" Multiplicity="*"/>` +
          `<End Role="End" Type="${esc(qualify(target))}" Multiplicity="0..1"/></Association>`,
      )
      return `<NavigationProperty Name="${esc(nav)}" Relationship="${TEST_NS}.${esc(assoc)}" FromRole="Begin" ToRole="End"/>`
    })
    const key = t.key ?? (Object.hasOwn(t.properties, 'Ref_Key') ? ['Ref_Key'] : [])
    const keyXml = key.length > 0 ? `<Key>${key.map((k) => `<PropertyRef Name="${esc(k)}"/>`).join('')}</Key>` : ''
    parts.push(`<EntityType Name="${esc(name)}">${keyXml}${properties(t.properties)}${navs.join('')}</EntityType>`)
  }
  for (const [name, t] of Object.entries(spec.sets ?? {})) entity(name, typeSpec(t))
  for (const [name, t] of Object.entries(spec.entities ?? {})) entity(name, typeSpec(t))
  for (const [name, props] of Object.entries(spec.complex ?? {})) {
    parts.push(`<ComplexType Name="${esc(name)}">${properties(props)}</ComplexType>`)
  }
  const sets = Object.keys(spec.sets ?? {}).map(
    (name) => `<EntitySet Name="${esc(name)}" EntityType="${TEST_NS}.${esc(name)}"/>`,
  )
  const fns = Object.entries(spec.functions ?? {}).flatMap(([set, byName]) =>
    Object.entries(byName).map(
      ([fn, rows]) =>
        `<FunctionImport Name="${esc(fn)}" IsBindable="true" IsSideEffecting="false" ` +
        `ReturnType="Collection(${esc(qualify(rows))})">` +
        `<Parameter Name="bindingParameter" Type="${TEST_NS}.${esc(set)}"/></FunctionImport>`,
    ),
  )
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">' +
    '<edmx:DataServices xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" ' +
    'm:DataServiceVersion="3.0" m:MaxDataServiceVersion="3.0">' +
    `<Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="${TEST_NS}">` +
    parts.join('') +
    associations.join('') +
    `<EntityContainer Name="${TEST_NS}" m:IsDefaultEntityContainer="true">${sets.join('')}${fns.join('')}</EntityContainer>` +
    '</Schema></edmx:DataServices></edmx:Edmx>'
  )
}

/** The `MetadataIndex` of `spec`, built as a live `$metadata` is. */
export function testIndex(spec: SchemaSpec): MetadataIndex {
  return buildMetadataIndex(testEdmx(spec))
}

/** The fields of a 1С catalog most tests read and write. */
export const CATALOG_FIELDS: Record<string, PropSpec> = {
  Ref_Key: { type: 'Edm.Guid', nullable: false },
  DataVersion: 'Edm.String',
  DeletionMark: 'Edm.Boolean',
  Code: 'Edm.String',
  Description: 'Edm.String',
}

/**
 * A schema with the sets tests use most — `Catalog_X`, `Catalog_Валюты`, `Document_X` (catalog fields, the
 * document with `Number` / `Date` / `Posted`), `AccumulationRegister_X` with its `Balance` / `Turnovers` /
 * `BalanceAndTurnovers` virtual tables — merged with `spec`'s own.
 */
export function withCommonSets(spec: SchemaSpec = {}): SchemaSpec {
  return {
    ...spec,
    entities: {
      AccumulationRegister_X_Balance: { Номенклатура_Key: 'Edm.Guid', КоличествоBalance: 'Edm.Double' },
      AccumulationRegister_X_Turnover: { Номенклатура_Key: 'Edm.Guid', КоличествоTurnover: 'Edm.Double' },
      AccumulationRegister_X_BalanceAndTurnover: {
        Номенклатура_Key: 'Edm.Guid',
        КоличествоOpeningBalance: 'Edm.Double',
        КоличествоClosingBalance: 'Edm.Double',
      },
      ...spec.entities,
    },
    functions: {
      AccumulationRegister_X: {
        Balance: 'AccumulationRegister_X_Balance',
        Turnovers: 'AccumulationRegister_X_Turnover',
        BalanceAndTurnovers: 'AccumulationRegister_X_BalanceAndTurnover',
      },
      ...spec.functions,
    },
    sets: {
      AccumulationRegister_X: {
        Recorder: { type: 'Edm.String', nullable: false },
        Recorder_Type: { type: 'Edm.String', nullable: false },
        Period: 'Edm.DateTime',
        LineNumber: 'Edm.Int64',
        Номенклатура_Key: 'Edm.Guid',
        Количество: 'Edm.Double',
      },
      Catalog_X: CATALOG_FIELDS,
      Catalog_Валюты: CATALOG_FIELDS,
      Document_X: {
        Ref_Key: { type: 'Edm.Guid', nullable: false },
        DataVersion: 'Edm.String',
        DeletionMark: 'Edm.Boolean',
        Number: 'Edm.String',
        Date: 'Edm.DateTime',
        Posted: 'Edm.Boolean',
      },
      ...spec.sets,
    },
  }
}

export const TEST_BASE_URL = 'http://example.test/odata'

/**
 * A client on `TEST_BASE_URL` with Basic `u:p`, `Europe/Moscow`, and the index of `withCommonSets(spec)` — `opts`
 * over all of it (`metadataIndex` among them).
 */
export function testClient(spec: SchemaSpec = {}, opts: Partial<ODataV3ClientOptions> = {}): ODataV3Client {
  return new ODataV3Client({
    baseUrl: TEST_BASE_URL,
    auth: BasicAuth({ username: 'u', password: 'p' }),
    serverTimezone: 'Europe/Moscow',
    metadataIndex: testIndex(withCommonSets(spec)),
    ...opts,
  })
}

/** The index of `withCommonSets()` — for a test that builds its client by hand. */
export const TEST_INDEX: MetadataIndex = testIndex(withCommonSets())
