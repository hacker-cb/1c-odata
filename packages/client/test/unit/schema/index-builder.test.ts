import { BasicAuth, InvalidArgumentError, ODataV3Client, OneCDateTime, parseMetadataIndex } from '@1c-odata/client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseEdmx } from '../../../src/schema/edmx-parser.js'
import { buildMetadataIndex, buildMetadataIndexFromModel } from '../../../src/schema/index-builder.js'

// Not from 1С — an EDMX whose names include `__proto__`, the one key plain assignment cannot add to `{}` (#275).
const PROTO_EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="__proto__">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="__proto__" Type="Edm.Int64" Nullable="true"/>
      </EntityType>
      <EntityType Name="Catalog_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="__proto__" EntityType="StandardODATA.__proto__"/>
        <EntitySet Name="Catalog_X" EntityType="StandardODATA.Catalog_X"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

describe('buildMetadataIndex — a name `__proto__` is an own key, never a prototype (#275)', () => {
  const index = buildMetadataIndexFromModel(parseEdmx(PROTO_EDMX))

  it('holds a type, a property and a set named `__proto__` as own entries; the dictionaries stay plain objects', () => {
    expect(Object.keys(index.schemas)).toEqual(['__proto__', 'Catalog_X'])
    expect(Object.getPrototypeOf(index.schemas)).toBe(Object.prototype)
    const proto = Object.getOwnPropertyDescriptor(index.schemas, '__proto__')?.value
    expect(Object.keys(proto.properties)).toEqual(['Ref_Key', '__proto__'])
    expect(Object.getPrototypeOf(proto.properties)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(proto.properties, '__proto__')?.value).toEqual({
      type: 'Edm.Int64',
      nullable: true,
    })
    expect(Object.keys(index.entitySetToType)).toEqual(['__proto__', 'Catalog_X'])
    expect(Object.getOwnPropertyDescriptor(index.entitySetToType, '__proto__')?.value).toBe('__proto__')
    expect(Object.getPrototypeOf(index.entitySetToType)).toBe(Object.prototype)
  })

  it('passes parseMetadataIndex, built and through a JSON round trip', () => {
    expect(parseMetadataIndex(index)).toBe(index)
    const revived = parseMetadataIndex(JSON.parse(JSON.stringify(index)))
    expect(Object.keys(revived.schemas)).toEqual(['__proto__', 'Catalog_X'])
    expect(revived.entitySetToType).toEqual(index.entitySetToType)
  })
})

// An EntitySet whose type lies in another namespace, and one whose type the EDMX lacks — not from 1С.
const DANGLING_EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Catalog_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Catalog_X" EntityType="StandardODATA.Catalog_X"/>
        <EntitySet Name="Foreign_Set" EntityType="Other.Catalog_Y"/>
        <EntitySet Name="Missing_Set" EntityType="StandardODATA.Catalog_Missing"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

describe('buildMetadataIndex — a set whose type has no schema is left out', () => {
  it('lists only sets whose type `schemas` holds, and the index loads through a JSON round trip', () => {
    const model = parseEdmx(DANGLING_EDMX)
    expect(model.entityContainer.entitySets.map((s) => s.name)).toEqual(['Catalog_X', 'Foreign_Set', 'Missing_Set'])
    const index = buildMetadataIndexFromModel(model)
    expect(index.entitySetToType).toEqual({ Catalog_X: 'Catalog_X' })
    expect(() => parseMetadataIndex(JSON.parse(JSON.stringify(index)))).not.toThrow()
  })
})

// Navigation properties (#283): the 1С shape (`0..1` target end), a `*` end 1С never declares, an Association
// the EDMX lacks, and a target in another namespace — the last three not from 1С.
const NAV_EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Document_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Файл" Type="Edm.Stream" Nullable="true"/>
        <Property Name="Файл_Base64Data" Type="Edm.Binary" Nullable="true"/>
        <Property Name="Файл_Type" Type="Edm.String" Nullable="true"/>
        <Property Name="Контрагент_Key" Type="Edm.Guid" Nullable="true"/>
        <NavigationProperty Name="Контрагент" Relationship="StandardODATA.Document_X_Контрагент" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="Строки" Relationship="StandardODATA.Document_X_Строки" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="Потерянная" Relationship="StandardODATA.Нет" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="Чужая" Relationship="StandardODATA.Document_X_Чужая" FromRole="Begin" ToRole="End"/>
      </EntityType>
      <EntityType Name="Catalog_Контрагенты">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Код" Type="Edm.Int64" Nullable="false"/>
      </EntityType>
      <EntityType Name="Catalog_Строки">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityType Name="Catalog_Y">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <Association Name="Document_X_Контрагент">
        <End Role="Begin" Type="StandardODATA.Document_X" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Контрагенты" Multiplicity="0..1"/>
      </Association>
      <Association Name="Document_X_Строки">
        <End Role="Begin" Type="StandardODATA.Document_X" Multiplicity="0..1"/>
        <End Role="End" Type="StandardODATA.Catalog_Строки" Multiplicity="*"/>
      </Association>
      <Association Name="Document_X_Чужая">
        <End Role="Begin" Type="StandardODATA.Document_X" Multiplicity="*"/>
        <End Role="End" Type="Other.Catalog_Z" Multiplicity="0..1"/>
      </Association>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Document_X" EntityType="StandardODATA.Document_X"/>
        <EntitySet Name="Catalog_Контрагенты" EntityType="StandardODATA.Catalog_Контрагенты"/>
        <EntitySet Name="Catalog_Строки" EntityType="StandardODATA.Catalog_Строки"/>
        <EntitySet Name="Catalog_Y" EntityType="StandardODATA.Catalog_Y"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

describe('buildMetadataIndex — navigation properties (#283)', () => {
  const index = buildMetadataIndexFromModel(parseEdmx(NAV_EDMX))

  it('records each resolvable navigation by its target local name; `collection: true` only for a `*` end', () => {
    expect(index.schemas.Document_X?.navigation).toEqual({
      Контрагент: { type: 'Catalog_Контрагенты' },
      Строки: { type: 'Catalog_Строки', collection: true },
    })
    // `collection` is written only where it is true — a 1С navigation carries `type` alone.
    expect(Object.keys(index.schemas.Document_X?.navigation?.Контрагент ?? {})).toEqual(['type'])
  })

  it('skips a navigation whose Association is missing or whose target lies in another namespace', () => {
    expect(index.schemas.Document_X?.navigation).not.toHaveProperty('Потерянная')
    expect(index.schemas.Document_X?.navigation).not.toHaveProperty('Чужая')
  })

  it('writes no `navigation` key for a type without navigations, and puts it after `valueStorages`', () => {
    expect(index.schemas.Catalog_Y).not.toHaveProperty('navigation')
    expect(Object.keys(index.schemas.Document_X ?? {})).toEqual(['properties', 'key', 'valueStorages', 'navigation'])
  })

  it('takes the target parseEdmx resolved — a model carrying `resolvedTargetType` without its Associations', () => {
    const model = parseEdmx(NAV_EDMX)
    const built = buildMetadataIndexFromModel({ ...model, associations: [] })
    // No Association to read a multiplicity off: a single entity.
    expect(built.schemas.Document_X?.navigation).toEqual({
      Контрагент: { type: 'Catalog_Контрагенты' },
      Строки: { type: 'Catalog_Строки' },
    })
  })

  it('gives a type declared twice the navigations of its last declaration, as its schema', () => {
    const model = parseEdmx(NAV_EDMX)
    const doc = model.entityTypes.find((t) => t.name === 'Document_X')
    if (doc === undefined) throw new Error('fixture lacks Document_X')
    const lastWithout = buildMetadataIndexFromModel({
      ...model,
      entityTypes: [...model.entityTypes, { ...doc, navigationProperties: [] }],
    })
    expect(lastWithout.schemas.Document_X).not.toHaveProperty('navigation')
    const lastWith = buildMetadataIndexFromModel({
      ...model,
      entityTypes: [{ ...doc, navigationProperties: [] }, ...model.entityTypes],
    })
    expect(lastWith.schemas.Document_X?.navigation).toEqual(index.schemas.Document_X?.navigation)
  })

  it('passes parseMetadataIndex, built and through a JSON round trip', () => {
    expect(parseMetadataIndex(index)).toBe(index)
    expect(parseMetadataIndex(JSON.parse(JSON.stringify(index))).schemas.Document_X?.navigation).toEqual(
      index.schemas.Document_X?.navigation,
    )
  })
})

describe('buildMetadataIndex — a ComplexType records its storages too (#290)', () => {
  const edmx = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Document_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Товары" Type="Collection(StandardODATA.Document_X_Товары_RowType)" Nullable="true"/>
      </EntityType>
      <ComplexType Name="Document_X_Товары_RowType">
        <Property Name="LineNumber" Type="Edm.Int64" Nullable="false"/>
        <Property Name="Параметры" Type="Edm.Stream" Nullable="true"/>
        <Property Name="Параметры_Base64Data" Type="Edm.Binary" Nullable="true"/>
        <Property Name="Параметры_Type" Type="Edm.String" Nullable="true"/>
      </ComplexType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Document_X" EntityType="StandardODATA.Document_X"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

  it("lists a tabular part row type's ValueStorage bases, as an EntityType's", () => {
    const index = buildMetadataIndexFromModel(parseEdmx(edmx))
    expect(index.schemas.Document_X_Товары_RowType?.valueStorages).toEqual(['Параметры'])
    expect(index.schemas.Document_X).not.toHaveProperty('valueStorages')
  })
})

// Virtual tables (#300), shaped as 1С declares them — a periodic register's SliceLast / SliceFirst returning its
// own type, an accumulation register's Balance returning `<type>_Balance` (a ComplexType) — beside what is no
// virtual table: a write function without ReturnType, a POST one returning a collection, one returning a
// primitive, an unbound one, one naming a set but not declared bindable, one returning a type the EDMX lacks, and one bound to a type no set has.
const VIRTUAL_EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="InformationRegister_Курсы">
        <Key><PropertyRef Name="Period"/></Key>
        <Property Name="Period" Type="Edm.DateTime" Nullable="false"/>
        <Property Name="Кратность" Type="Edm.Int64" Nullable="true"/>
      </EntityType>
      <EntityType Name="AccumulationRegister_Товары">
        <Key><PropertyRef Name="Recorder"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
      </EntityType>
      <EntityType Name="Document_X">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <ComplexType Name="AccumulationRegister_Товары_Balance">
        <Property Name="КоличествоBalance" Type="Edm.Double" Nullable="true"/>
      </ComplexType>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="InformationRegister_Курсы" EntityType="StandardODATA.InformationRegister_Курсы"/>
        <EntitySet Name="AccumulationRegister_Товары" EntityType="StandardODATA.AccumulationRegister_Товары"/>
        <EntitySet Name="Document_X" EntityType="StandardODATA.Document_X"/>
        <FunctionImport Name="SliceLast" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.InformationRegister_Курсы)">
          <Parameter Name="bindingParameter" Type="StandardODATA.InformationRegister_Курсы"/>
          <Parameter Name="Period" Type="Edm.DateTime"/>
        </FunctionImport>
        <FunctionImport Name="__proto__" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.InformationRegister_Курсы)">
          <Parameter Name="bindingParameter" Type="StandardODATA.InformationRegister_Курсы"/>
        </FunctionImport>
        <FunctionImport Name="Balance" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.AccumulationRegister_Товары_Balance)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccumulationRegister_Товары"/>
        </FunctionImport>
        <FunctionImport Name="Turnovers" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.AccumulationRegister_Товары_Turnover)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccumulationRegister_Товары"/>
        </FunctionImport>
        <FunctionImport Name="Post" IsBindable="true" IsSideEffecting="true">
          <Parameter Name="bindingParameter" Type="StandardODATA.Document_X"/>
        </FunctionImport>
        <FunctionImport Name="Write" IsBindable="true" IsSideEffecting="true" ReturnType="Collection(StandardODATA.Document_X)">
          <Parameter Name="bindingParameter" Type="StandardODATA.Document_X"/>
        </FunctionImport>
        <FunctionImport Name="Count" IsBindable="true" IsSideEffecting="false" ReturnType="Edm.Int32">
          <Parameter Name="bindingParameter" Type="StandardODATA.Document_X"/>
        </FunctionImport>
        <FunctionImport Name="Free" IsSideEffecting="false" ReturnType="Collection(StandardODATA.Document_X)"/>
        <FunctionImport Name="Loose" IsSideEffecting="false" ReturnType="Collection(StandardODATA.Document_X)">
          <Parameter Name="bindingParameter" Type="StandardODATA.Document_X"/>
        </FunctionImport>
        <FunctionImport Name="SliceFirst" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.Document_X)">
          <Parameter Name="bindingParameter" Type="StandardODATA.InformationRegister_Нет"/>
        </FunctionImport>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

describe('buildMetadataIndex — the row types of virtual tables (#300)', () => {
  const model = parseEdmx(VIRTUAL_EDMX)
  const index = buildMetadataIndexFromModel(model)

  it('records each bound function returning rows of a type it holds, by set then by name, as an own key', () => {
    expect(Object.keys(index.functions ?? {})).toEqual(['InformationRegister_Курсы', 'AccumulationRegister_Товары'])
    const курсы = index.functions?.InformationRegister_Курсы as Record<string, unknown>
    expect(Object.keys(курсы)).toEqual(['SliceLast', '__proto__'])
    expect(курсы.SliceLast).toEqual({ type: 'InformationRegister_Курсы' })
    expect(Object.getOwnPropertyDescriptor(курсы, '__proto__')?.value).toEqual({ type: 'InformationRegister_Курсы' })
    expect(Object.getPrototypeOf(курсы)).toBe(Object.prototype)
    // Turnovers' type is not in the EDMX: left out, never a dangling entry.
    expect(index.functions?.AccumulationRegister_Товары).toEqual({
      Balance: { type: 'AccumulationRegister_Товары_Balance' },
    })
  })

  it('goes last, and only where there is one — an index without virtual tables has no key', () => {
    expect(Object.keys(index).at(-1)).toBe('functions')
    expect(Object.hasOwn(buildMetadataIndexFromModel(parseEdmx(PROTO_EDMX)), 'functions')).toBe(false)
  })

  it('passes parseMetadataIndex through a JSON round trip', () => {
    expect(parseMetadataIndex(JSON.parse(JSON.stringify(index))).functions).toEqual(index.functions)
  })
})

// #318 — the dimensions of a virtual table's row, shaped as 1С declares them: the row (`<Reg>_Balance`, a
// ComplexType) carries only `<X>_Key`; the navigations are on the register's `<Reg>_RecordType`. Beside them what
// gets none: a `_Key` whose record type declares no navigation (`Партия`), a row property already named as the
// navigation, and a row type two registers return with different navigations. An accounting register's dimension
// split by side (#330): `Account` from the pair `AccountDr` / `AccountCr` with one target; none for a pair whose
// sides lead apart (`Валюта`), for one side alone (`Подразделение`), nor for `BalancedAccount_Key`.
const ROW_NAV_EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
      <EntityType Name="Catalog_Номенклатура">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Код" Type="Edm.Int64" Nullable="true"/>
        <Property Name="Создан" Type="Edm.DateTime" Nullable="true"/>
      </EntityType>
      <EntityType Name="Catalog_Склады">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityType Name="Catalog_Другая">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityType Name="ChartOfAccounts_Хоз">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
      </EntityType>
      <EntityType Name="AccumulationRegister_Товары">
        <Key><PropertyRef Name="Recorder"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
      </EntityType>
      <EntityType Name="AccumulationRegister_Товары_RecordType">
        <Key><PropertyRef Name="Recorder"/><PropertyRef Name="LineNumber"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
        <Property Name="LineNumber" Type="Edm.Int64" Nullable="false"/>
        <Property Name="Номенклатура_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Склад_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Партия_Key" Type="Edm.Guid" Nullable="true"/>
        <NavigationProperty Name="Номенклатура" Relationship="StandardODATA.Товары_Номенклатура" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="Склад" Relationship="StandardODATA.Товары_Склад" FromRole="Begin" ToRole="End"/>
      </EntityType>
      <EntityType Name="AccumulationRegister_Другой">
        <Key><PropertyRef Name="Recorder"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
      </EntityType>
      <EntityType Name="AccumulationRegister_Другой_RecordType">
        <Key><PropertyRef Name="Recorder"/><PropertyRef Name="LineNumber"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
        <Property Name="LineNumber" Type="Edm.Int64" Nullable="false"/>
        <Property Name="Номенклатура_Key" Type="Edm.Guid" Nullable="true"/>
        <NavigationProperty Name="Номенклатура" Relationship="StandardODATA.Другой_Номенклатура" FromRole="Begin" ToRole="End"/>
      </EntityType>
      <EntityType Name="AccountingRegister_Хоз">
        <Key><PropertyRef Name="Recorder"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
      </EntityType>
      <EntityType Name="AccountingRegister_Хоз_RecordType">
        <Key><PropertyRef Name="Recorder"/><PropertyRef Name="LineNumber"/></Key>
        <Property Name="Recorder" Type="Edm.String" Nullable="false"/>
        <Property Name="LineNumber" Type="Edm.Int64" Nullable="false"/>
        <Property Name="AccountDr_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="AccountCr_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="ВалютаDr_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="ВалютаCr_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="ПодразделениеDr_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Склад_Key" Type="Edm.Guid" Nullable="true"/>
        <NavigationProperty Name="AccountDr" Relationship="StandardODATA.Хоз_AccountDr" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="AccountCr" Relationship="StandardODATA.Хоз_AccountCr" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="ВалютаDr" Relationship="StandardODATA.Хоз_ВалютаDr" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="ВалютаCr" Relationship="StandardODATA.Хоз_ВалютаCr" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="ПодразделениеDr" Relationship="StandardODATA.Хоз_ПодразделениеDr" FromRole="Begin" ToRole="End"/>
        <NavigationProperty Name="Склад" Relationship="StandardODATA.Хоз_Склад" FromRole="Begin" ToRole="End"/>
      </EntityType>
      <ComplexType Name="AccumulationRegister_Товары_Balance">
        <Property Name="Номенклатура_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Склад_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Партия_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="КоличествоBalance" Type="Edm.Double" Nullable="true"/>
      </ComplexType>
      <ComplexType Name="AccumulationRegister_Товары_Turnover">
        <Property Name="Номенклатура_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Номенклатура" Type="Edm.String" Nullable="true"/>
        <Property Name="Склад_Key" Type="Edm.Guid" Nullable="true"/>
      </ComplexType>
      <ComplexType Name="Общая_Balance">
        <Property Name="Номенклатура_Key" Type="Edm.Guid" Nullable="true"/>
      </ComplexType>
      <ComplexType Name="AccountingRegister_Хоз_Balance">
        <Property Name="Account_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Склад_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Валюта_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="Подразделение_Key" Type="Edm.Guid" Nullable="true"/>
        <Property Name="BalancedAccount_Key" Type="Edm.Guid" Nullable="true"/>
      </ComplexType>
      <Association Name="Товары_Номенклатура">
        <End Role="Begin" Type="StandardODATA.AccumulationRegister_Товары_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Номенклатура" Multiplicity="0..1"/>
      </Association>
      <Association Name="Товары_Склад">
        <End Role="Begin" Type="StandardODATA.AccumulationRegister_Товары_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Склады" Multiplicity="0..1"/>
      </Association>
      <Association Name="Другой_Номенклатура">
        <End Role="Begin" Type="StandardODATA.AccumulationRegister_Другой_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Другая" Multiplicity="0..1"/>
      </Association>
      <Association Name="Хоз_AccountDr">
        <End Role="Begin" Type="StandardODATA.AccountingRegister_Хоз_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.ChartOfAccounts_Хоз" Multiplicity="0..1"/>
      </Association>
      <Association Name="Хоз_AccountCr">
        <End Role="Begin" Type="StandardODATA.AccountingRegister_Хоз_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.ChartOfAccounts_Хоз" Multiplicity="0..1"/>
      </Association>
      <Association Name="Хоз_ВалютаDr">
        <End Role="Begin" Type="StandardODATA.AccountingRegister_Хоз_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Номенклатура" Multiplicity="0..1"/>
      </Association>
      <Association Name="Хоз_ВалютаCr">
        <End Role="Begin" Type="StandardODATA.AccountingRegister_Хоз_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Другая" Multiplicity="0..1"/>
      </Association>
      <Association Name="Хоз_ПодразделениеDr">
        <End Role="Begin" Type="StandardODATA.AccountingRegister_Хоз_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Склады" Multiplicity="0..1"/>
      </Association>
      <Association Name="Хоз_Склад">
        <End Role="Begin" Type="StandardODATA.AccountingRegister_Хоз_RecordType" Multiplicity="*"/>
        <End Role="End" Type="StandardODATA.Catalog_Склады" Multiplicity="0..1"/>
      </Association>
      <EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Catalog_Номенклатура" EntityType="StandardODATA.Catalog_Номенклатура"/>
        <EntitySet Name="Catalog_Склады" EntityType="StandardODATA.Catalog_Склады"/>
        <EntitySet Name="Catalog_Другая" EntityType="StandardODATA.Catalog_Другая"/>
        <EntitySet Name="ChartOfAccounts_Хоз" EntityType="StandardODATA.ChartOfAccounts_Хоз"/>
        <EntitySet Name="AccumulationRegister_Товары" EntityType="StandardODATA.AccumulationRegister_Товары"/>
        <EntitySet Name="AccumulationRegister_Товары_RecordType" EntityType="StandardODATA.AccumulationRegister_Товары_RecordType"/>
        <EntitySet Name="AccumulationRegister_Другой" EntityType="StandardODATA.AccumulationRegister_Другой"/>
        <EntitySet Name="AccumulationRegister_Другой_RecordType" EntityType="StandardODATA.AccumulationRegister_Другой_RecordType"/>
        <EntitySet Name="AccountingRegister_Хоз" EntityType="StandardODATA.AccountingRegister_Хоз"/>
        <EntitySet Name="AccountingRegister_Хоз_RecordType" EntityType="StandardODATA.AccountingRegister_Хоз_RecordType"/>
        <FunctionImport Name="Balance" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.AccumulationRegister_Товары_Balance)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccumulationRegister_Товары"/>
        </FunctionImport>
        <FunctionImport Name="Turnovers" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.AccumulationRegister_Товары_Turnover)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccumulationRegister_Товары"/>
        </FunctionImport>
        <FunctionImport Name="Общие" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.Общая_Balance)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccumulationRegister_Товары"/>
        </FunctionImport>
        <FunctionImport Name="Общие" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.Общая_Balance)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccumulationRegister_Другой"/>
        </FunctionImport>
        <FunctionImport Name="Balance" IsBindable="true" IsSideEffecting="false" ReturnType="Collection(StandardODATA.AccountingRegister_Хоз_Balance)">
          <Parameter Name="bindingParameter" Type="StandardODATA.AccountingRegister_Хоз"/>
        </FunctionImport>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`

describe('buildMetadataIndex — the navigations of a virtual table row (#318)', () => {
  const model = parseEdmx(ROW_NAV_EDMX)
  const index = buildMetadataIndexFromModel(model)

  it("gives the row the record type's navigation `<X>` for each `<X>_Key` it has", () => {
    expect(index.schemas.AccumulationRegister_Товары_Balance?.navigation).toEqual({
      Номенклатура: { type: 'Catalog_Номенклатура' },
      Склад: { type: 'Catalog_Склады' },
    })
    // The key goes last, after `properties`, as on an EntityType.
    expect(Object.keys(index.schemas.AccumulationRegister_Товары_Balance ?? {})).toEqual(['properties', 'navigation'])
  })

  it('derives nothing the record type does not declare, and never shadows a property of the row', () => {
    // `Партия_Key`: the record type declares no `Партия` — no entry.
    expect(index.schemas.AccumulationRegister_Товары_Balance?.navigation).not.toHaveProperty('Партия')
    // The row has a property `Номенклатура`: it stays the property, only `Склад` is a navigation.
    expect(index.schemas.AccumulationRegister_Товары_Turnover?.navigation).toEqual({
      Склад: { type: 'Catalog_Склады' },
    })
  })

  it('gives an accounting register row `<X>` from its record type pair `<X>Dr` / `<X>Cr` with one target (#330)', () => {
    // `Account` ← `AccountDr` / `AccountCr`, both to `ChartOfAccounts_Хоз`. `Валюта`: the sides lead apart — none.
    // `Подразделение`: only `ПодразделениеDr` is declared — none. `BalancedAccount`: a correspondence is a
    // `Turnovers` row's alone (#370) — none on a `Balance` row.
    expect(index.schemas.AccountingRegister_Хоз_Balance?.navigation).toEqual({
      Account: { type: 'ChartOfAccounts_Хоз' },
      Склад: { type: 'Catalog_Склады' },
    })
    // Its own object, not the record type's `AccountDr`.
    const account = index.schemas.AccountingRegister_Хоз_Balance?.navigation?.Account
    expect(account).not.toBe(index.schemas.AccountingRegister_Хоз_RecordType?.navigation?.AccountDr)
  })

  it('never lets a Dr/Cr pair stand in for an `<X>` the record type has, its target missing (#330)', () => {
    // `Валюта` of the record type leads to a type the EDMX does not hold, so the index records no navigation for it;
    // its `ВалютаDr` / `ВалютаCr` lead to one held type. The row's `Валюта` stays without one, as before.
    const xml = ROW_NAV_EDMX.replace(
      '<Property Name="AccountDr_Key" Type="Edm.Guid" Nullable="true"/>',
      '<Property Name="AccountDr_Key" Type="Edm.Guid" Nullable="true"/><Property Name="Склад2_Key" Type="Edm.Guid" Nullable="true"/><Property Name="Склад2Dr_Key" Type="Edm.Guid" Nullable="true"/><Property Name="Склад2Cr_Key" Type="Edm.Guid" Nullable="true"/>',
    )
      .replace(
        '<NavigationProperty Name="AccountDr" Relationship="StandardODATA.Хоз_AccountDr" FromRole="Begin" ToRole="End"/>',
        '<NavigationProperty Name="AccountDr" Relationship="StandardODATA.Хоз_AccountDr" FromRole="Begin" ToRole="End"/><NavigationProperty Name="Склад2" Relationship="StandardODATA.Хоз_Склад2" FromRole="Begin" ToRole="End"/><NavigationProperty Name="Склад2Dr" Relationship="StandardODATA.Хоз_Склад" FromRole="Begin" ToRole="End"/><NavigationProperty Name="Склад2Cr" Relationship="StandardODATA.Хоз_Склад" FromRole="Begin" ToRole="End"/>',
      )
      .replace(
        '<Property Name="BalancedAccount_Key" Type="Edm.Guid" Nullable="true"/>',
        '<Property Name="BalancedAccount_Key" Type="Edm.Guid" Nullable="true"/><Property Name="Склад2_Key" Type="Edm.Guid" Nullable="true"/>',
      )
      .replace(
        '<Association Name="Хоз_Склад">',
        '<Association Name="Хоз_Склад2"><End Role="Begin" Type="StandardODATA.AccountingRegister_Хоз_RecordType" Multiplicity="*"/><End Role="End" Type="StandardODATA.Catalog_Нет" Multiplicity="0..1"/></Association><Association Name="Хоз_Склад">',
      )
    const built = buildMetadataIndexFromModel(parseEdmx(xml))
    expect(built.schemas.AccountingRegister_Хоз_RecordType?.navigation).toHaveProperty('Склад2Dr')
    expect(built.schemas.AccountingRegister_Хоз_RecordType?.navigation).not.toHaveProperty('Склад2')
    expect(built.schemas.AccountingRegister_Хоз_Balance?.navigation).not.toHaveProperty('Склад2')
    expect(built.schemas.AccountingRegister_Хоз_Balance?.navigation).toHaveProperty('Account')
  })

  it('gives none to a row type two registers return with different navigations', () => {
    expect(index.schemas.Общая_Balance).not.toHaveProperty('navigation')
  })

  it('loads back through a JSON round trip', () => {
    expect(parseMetadataIndex(JSON.parse(JSON.stringify(index))).schemas).toEqual(index.schemas)
  })

  it('gives each schema its own navigation object — one changed leaves the others as they were', () => {
    const built = buildMetadataIndexFromModel(model)
    const balance = built.schemas.AccumulationRegister_Товары_Balance?.navigation
    if (balance?.Склад === undefined) throw new Error('fixture: Balance lacks Склад')
    balance.Склад.type = 'Catalog_Другая'
    expect(built.schemas.AccumulationRegister_Товары_Turnover?.navigation?.Склад?.type).toBe('Catalog_Склады')
    expect(built.schemas.AccumulationRegister_Товары_RecordType?.navigation?.Склад?.type).toBe('Catalog_Склады')
  })

  describe('read through the client', () => {
    // Checked live (GET only): УТ 11.5 `AccumulationRegister_ТоварыНаСкладах/Balance()?$expand=Номенклатура,Склад`
    // sends the entity under `Номенклатура`, beside `Номенклатура_Key`.
    const server = setupServer(
      // The path goes percent-encoded (the Cyrillic, and the `/` inside the one segment `query()` takes).
      http.get(/Balance/, ({ request }) =>
        HttpResponse.json({
          value: [
            {
              Номенклатура_Key: '00000000-0000-0000-0000-000000000001',
              Склад_Key: '00000000-0000-0000-0000-000000000002',
              Партия_Key: '00000000-0000-0000-0000-000000000003',
              КоличествоBalance: 3,
              // Only where the request asked for it, as 1С sends it.
              ...(new URL(request.url).searchParams.get('$expand') === 'Номенклатура'
                ? {
                    Номенклатура: {
                      Ref_Key: '00000000-0000-0000-0000-000000000001',
                      Код: '5',
                      Создан: '2026-01-02T03:04:05',
                    },
                  }
                : {}),
            },
          ],
        }),
      ),
    )
    beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
    afterAll(() => server.close())

    it('an expanded dimension of a Balance row is read with its own schema', async () => {
      const client = new ODataV3Client({
        baseUrl: 'http://example.test/odata',
        auth: BasicAuth({ username: 'u', password: 'p' }),
        serverTimezone: 'Europe/Moscow',
        metadataIndex: index,
      })
      const { value } = await client
        .query<Record<string, unknown>>('AccumulationRegister_Товары/Balance()')
        .expand('Номенклатура')
        .get()
      const item = value[0]?.Номенклатура as Record<string, unknown>
      expect(item.Код).toBe(5) // Edm.Int64 per `int64Mode: 'number'` — schema-less it stayed the string "5"
      expect(OneCDateTime.isOneCDateTime(item.Создан)).toBe(true)
    })
  })
})

/** `buildMetadataIndex` as untyped code calls it — with the options 0.14 removed. */
const buildWith = buildMetadataIndex as unknown as (edmxXml: string, opts: unknown) => unknown

// 0.14 (#367): the index is the schema alone — the data shape is the client's.
describe('buildMetadataIndex — no shape', () => {
  it('builds an index without shape', () => {
    expect(buildMetadataIndexFromModel(parseEdmx(PROTO_EDMX))).not.toHaveProperty('shape')
    expect(buildMetadataIndex(PROTO_EDMX)).not.toHaveProperty('shape')
  })

  it.each([[{ int64Mode: 'bigint' }], [{ int64Mode: 'BigInt' }], ['bigint'], [null]])(
    'refuses the removed shape option %j, naming it and the client option',
    (shape) => {
      let err: unknown
      try {
        buildWith(PROTO_EDMX, { shape })
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(InvalidArgumentError)
      expect((err as InvalidArgumentError).argument).toBe('shape')
      expect((err as Error).message).toMatch(/ClientOptions\.shape \/ Connection\.shape/)
    },
  )

  it('takes no options, an empty one or undefined ones', () => {
    expect(buildWith(PROTO_EDMX, undefined)).toEqual(buildMetadataIndex(PROTO_EDMX))
    expect(buildWith(PROTO_EDMX, {})).toEqual(buildMetadataIndex(PROTO_EDMX))
    expect(buildWith(PROTO_EDMX, { shape: undefined, filter: undefined })).toEqual(buildMetadataIndex(PROTO_EDMX))
  })
})

describe('buildMetadataIndex — from EDMX text', () => {
  it('builds what the model path builds from the same text', () => {
    expect(buildMetadataIndex(PROTO_EDMX)).toEqual(buildMetadataIndexFromModel(parseEdmx(PROTO_EDMX)))
  })

  it.each([
    ['a parsed model', parseEdmx(PROTO_EDMX)],
    ['undefined', undefined],
    ['a Buffer', Buffer.from(PROTO_EDMX)],
  ])('refuses %s for the text, naming edmxXml', (_, edmxXml) => {
    expect(() => buildMetadataIndex(edmxXml as never)).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', argument: 'edmxXml' }),
    )
  })

  it('refuses text that is no EDMX document with MetadataError', () => {
    expect(() => buildMetadataIndex('<html></html>')).toThrow(expect.objectContaining({ name: 'MetadataError' }))
  })

  // 0.14 removed `filter`: passed from untyped code, it is refused rather than ignored.
  it('refuses the removed filter option', () => {
    expect(() => buildWith(PROTO_EDMX, { filter: () => true })).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', argument: 'filter' }),
    )
  })
})
