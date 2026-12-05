// packages/client/src/query/schema-check.ts

import { InvalidArgumentError } from '../errors.js'
import { schemaOfType, typeNameOfPath } from '../schema-lookup.js'
import type { EntitySchema, MetadataIndex } from '../validate.js'

/**
 * The schema of a path a request goes to — an entity set (`Catalog_X`), or a
 * read function bound to one, a register's virtual table
 * (`AccumulationRegister_X/Balance(…)`, #300) — with its type's local name.
 *
 * The one check every read and write makes before its request: a path whose
 * type the index does not hold is an `InvalidArgumentError`
 * (`argument: 'entitySet'`) and no request goes — without a schema no value of
 * the reply can be read and none of a body written (0.14: the schema is
 * required). The index is the client's current one; it is never refreshed
 * here.
 *
 * @throws InvalidArgumentError — the index holds no type for `path`.
 * @internal
 */
export function requirePathSchema(index: MetadataIndex, path: string): { typeName: string; schema: EntitySchema } {
  const typeName = typeNameOfPath(index, path)
  const schema = schemaOfType(index, typeName)
  if (typeName === undefined || schema === undefined) {
    throw new InvalidArgumentError(
      `${typeof path === 'string' ? JSON.stringify(path) : `A ${typeof path}`} is not in the schema: no entity set or virtual table of that name — ` +
        'check the name, or refresh the schema if the base gained it',
      { argument: 'entitySet', received: path },
    )
  }
  return { typeName, schema }
}

/**
 * {@link requirePathSchema} for a write, or a read of one entity by its key
 * (`entity(set, key)`, its streams): the path must be an entity set — a
 * virtual table (`<Set>/<Function>(…)`) is read-only and has no entity to
 * address, so either is an `InvalidArgumentError` (`argument: 'entitySet'`)
 * before any request.
 *
 * @throws InvalidArgumentError — the path is no entity set the index holds.
 * @internal
 */
export function requireSetSchema(index: MetadataIndex, entitySet: string): { typeName: string; schema: EntitySchema } {
  const found = requirePathSchema(index, entitySet)
  if (!Object.hasOwn(index.entitySetToType, entitySet)) {
    throw new InvalidArgumentError(
      `${JSON.stringify(entitySet)} is a virtual table — read-only, with no entity to address by key: a write or an entity's read goes to an entity set`,
      { argument: 'entitySet', received: entitySet },
    )
  }
  return found
}
