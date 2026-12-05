// @1c-odata/metadata — 1С OData V3 schema toolkit.
//
// EDMX ($metadata) parsing and runtime MetadataIndex building — runs
// @1c-odata/client against any base at runtime.

// ── error types (re-exported from @1c-odata/client so consumers can catch
//    metadata/EDMX failures without a separate client import) ──
export { MetadataError, ODataError } from '@1c-odata/client'
// ── schema analysis ──
export { detectValueStorage } from './analysis/value-storage.js'
// ── runtime client ──
export { type CreateDynamicClientOptions, createDynamicClient } from './dynamic-client.js'
// ── $metadata download ──
export {
  DEFAULT_METADATA_RETRY_POLICY,
  type FetchMetadataIndexOptions,
  type FetchMetadataXmlOptions,
  fetchMetadataIndex,
  fetchMetadataXml,
} from './fetch.js'
// ── runtime MetadataIndex building ──
export { type BuildMetadataIndexOptions, buildMetadataIndex } from './index-builder.js'
export type {
  EdmxAssociation,
  EdmxComplexType,
  EdmxEntityContainer,
  EdmxEntitySet,
  EdmxEntityType,
  EdmxEnumType,
  EdmxFunctionImport,
  EdmxModel,
  EdmxNavigationProperty,
  EdmxParameter,
  EdmxProperty,
} from './parser/ast.js'
// ── 1С entity-kind classification ──
export { classifyEntity, KIND_ORDER, type Kind, tailName } from './parser/classifier.js'
// ── EDMX parsing ──
export { parseEdmx } from './parser/edmx-parser.js'
