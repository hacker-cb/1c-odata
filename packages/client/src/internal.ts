// packages/client/src/internal.ts
/**
 * Internal subpath: cross-package escape hatch for the other `@1c-odata/*`
 * packages and integration tests.
 *
 * Symbols re-exported here are NOT semver-stable. Minor releases MAY break
 * them. End-user code should never import from `@1c-odata/client/internal`.
 *
 * See `STABILITY.md` for the boundary policy.
 */

export { assertAuthHeader, assertBasicUsername } from './auth/basic.js'
export { assertRetryPolicy, assertTimeout } from './client/options.js'
export { assertConnection, assertServerTimezone, assertServiceRoot, assertShape, pinConnection } from './connection.js'
export { requestWithRetry } from './http/retry.js'
export type { AttemptTrace, RawResponse, RequestConfig, StreamResponse, TransportOptions } from './http/transport.js'
export { request, requestStream } from './http/transport.js'
export { setOwn } from './own-key.js'
export type { CollectionResult } from './parser.js'
export { MINIMALMETADATA_JSON, NOMETADATA_JSON, readFormat } from './read-format.js'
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
} from './schema/ast.js'
export { classifyEntity, KIND_ORDER, type Kind, tailName } from './schema/classifier.js'
export { parseEdmx } from './schema/edmx-parser.js'
export {
  type FetchMetadataIndexOptions,
  type FetchMetadataXmlOptions,
  fetchMetadataIndex,
  fetchMetadataXml,
} from './schema/fetch.js'
export { INDEX_FORMAT_VERSION, schemaFingerprint } from './schema/fingerprint.js'
export { buildMetadataIndexFromModel } from './schema/index-builder.js'
export { schemaKey } from './schema/key.js'
// The client's self-healing refresh marker (#384) — for tests.
export { selfHealing } from './schema/source.js'
export { detectValueStorage } from './schema/value-storage.js'
export { schemaOfRef, schemaOfSet, schemaOfType, typeNameOfRef, typeNameOfSet } from './schema-lookup.js'
