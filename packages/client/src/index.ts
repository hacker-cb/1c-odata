// packages/client/src/index.ts
export type { AuthOptions, BasicAuthOptions } from './auth/basic.js'
export { BasicAuth } from './auth/basic.js'
export type { ClientOptions, MutationOptions, RequestOptions, RetryPolicy } from './client/options.js'
export { DEFAULT_RETRY_POLICY } from './client/options.js'
// V3 client + handles
export { ODataV3Client, type ODataV3ClientOptions } from './client/v3-client.js'
export { V3DocumentHandle, V3EntityHandle, V3EntitySetHandle } from './client/v3-handles.js'
export { type PageOptions, V3QueryBuilder } from './client/v3-query.js'
export type { Connection, DataShape, DecimalMode, Int64Mode } from './connection.js'
export {
  connectionAuth,
  DEFAULT_SHAPE,
  defineConnection,
  parseConnectionUrl,
  validateConnection,
} from './connection.js'
export type {
  ConcurrencyErrorOptions,
  ConsistencyErrorOptions,
  ConsistencyReason,
  ErrorFormat,
  HTTPErrorOptions,
  InvalidArgumentErrorOptions,
  ODataErrorBody,
  ODataErrorOptions,
  ParseErrorOptions,
  RequestContext,
  SchemaMismatchErrorOptions,
  SchemaNamePlace,
  TimeoutErrorOptions,
  UnknownSchemaNameErrorOptions,
} from './errors.js'
export {
  BusinessError,
  ConcurrencyError,
  ConsistencyError,
  HTTPError,
  InvalidArgumentError,
  MetadataError,
  NetworkError,
  ODataError,
  ParseError,
  PermissionError,
  SchemaMismatchError,
  TimeoutError,
  UnknownSchemaNameError,
} from './errors.js'
export { toFilterString } from './filter.js'
export type { ODataV3FunctionsBase, WithInstanceRef } from './functions.js'
export type { ConsoleHookOptions } from './hooks/console.js'
export { consoleHook } from './hooks/console.js'
export type { RequestEvent, RequestHooks, ResponseEvent, SchemaRefreshedEvent } from './hooks/types.js'
export { OneCDateTime } from './one-c-datetime.js'
export { parseMetadataIndex } from './parse-metadata-index.js'
export type { QueryState } from './query/builder.js'
export { QueryBuilder } from './query/builder.js'
export type { ChainedFieldExpr, FieldExpr, FieldExprMap, FilterExpression } from './query/filter-internal.js'
export {
  type BalanceArgs,
  type DrCrTurnoversArgs,
  type ReadFiCountOptions,
  type ReadFiOptions,
  type ReadFiPage,
  type RecordsWithExtDimensionsArgs,
  RegisterHelper,
  type SliceArgs,
  type TurnoversArgs,
} from './register.js'
export { clientOptionsFromConnection } from './runtime.js'
export { type CreateClientOptions, createClient } from './schema/create-client.js'
export { DEFAULT_METADATA_RETRY_POLICY } from './schema/fetch.js'
export type { SchemaFingerprint } from './schema/fingerprint.js'
export { buildMetadataIndex } from './schema/index-builder.js'
export {
  defaultSchemaSource,
  type Schema,
  type SchemaEvent,
  type SchemaGetOptions,
  type SchemaLoadReason,
  type SchemaRefreshOptions,
  SchemaSource,
  type SchemaSourceOptions,
  type SchemaStore,
} from './schema/source.js'
export type { ParseInZoneOptions, ZoneDisambiguation } from './timezone.js'
export { formatInZone, parseInZone } from './timezone.js'
export type { Entity, Guid, UntypedEntity, ValueStorage } from './types/core.js'
export { EMPTY_GUID, ONEC_EMPTY_DATE } from './types/core.js'
export type { EntityKey } from './url-builder.js'
export { normalizeBaseUrl } from './url-builder.js'
export type {
  EntitySchema,
  FunctionSchema,
  MetadataIndex,
  NavigationSchema,
  PropertySchema,
  ValidateEntityOptions,
  ValidationErrorOptions,
  ValidationIssue,
  ValidationResult,
} from './validate.js'
export { ValidationError, validateEntity } from './validate.js'
export type { ReadStreamResult, WriteStreamInput } from './value-storage.js'
