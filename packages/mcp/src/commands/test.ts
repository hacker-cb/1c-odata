import { ConnectionPool } from '../connection-pool.js'
import { FileConnectionSource } from '../file-connection-source.js'
import { dataDirSchemaSource } from '../schema-store.js'

export interface TestOptions {
  dataDir: string
  name: string
  insecure?: boolean
}

/**
 * Verify a stored connection by resolving its password and downloading
 * `$metadata` — from 1С, never answered by the stored schema, which this
 * download then replaces for the server's next start.
 */
export async function runTest(opts: TestOptions): Promise<void> {
  const pool = new ConnectionPool(
    new FileConnectionSource({ dataDir: opts.dataDir, insecure: opts.insecure ?? false }),
    {
      schemaSource: dataDirSchemaSource(opts.dataDir),
    },
  )
  process.stdout.write(`Connecting to "${opts.name}"…\n`)
  const { connection, client } = await pool.refresh(opts.name)
  const index = client.metadataIndex
  const types = Object.keys(index.schemas).length
  const sets = Object.keys(index.entitySetToType).length
  process.stdout.write(
    `✓ Connected to ${connection.baseUrl}. Schema "${index.schemaNamespace}": ${types} entity types, ${sets} entity sets.\n`,
  )
}
