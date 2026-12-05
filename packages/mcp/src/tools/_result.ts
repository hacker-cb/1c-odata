import { SchemaMismatchError, UnknownSchemaNameError } from '@1c-odata/client'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { errorText } from '../redact.js'
import { toJsonSafe } from '../rows.js'

/**
 * Wrap a tool body in a uniform result shape:
 * - success → a human-readable `summary` plus the JSON `data` (in `content` text
 *   so any client surfaces it, and in `structuredContent` for structured clients);
 * - thrown → `isError: true` with a redacted message (no leaked credentials);
 *   a reply that departs from the connection's schema (`SchemaMismatchError`,
 *   #370) says how to go on. The server's clients are bound to its schema
 *   source (#377): such a reply has already made the client try to reload the
 *   schema once. Where that failed (the error's `cause`), the way on is
 *   `refresh_metadata` later; otherwise — reloaded and still departing, or
 *   reloaded too recently to try again — an explicit `refresh_metadata` where
 *   the base was just changed, or leaving the fields out.
 *
 * The data is embedded in the text block because, without an `outputSchema`,
 * MCP clients are not required to read `structuredContent`.
 */
export async function toolResult(
  body: () => Promise<{ summary: string; data: Record<string, unknown> }>,
): Promise<CallToolResult> {
  try {
    const { summary, data } = await body()
    const safe = toJsonSafe(data) as Record<string, unknown>
    // Compact JSON (no indentation): the data block is machine-read; the
    // human-readable gist is the `summary` line above it. Pretty-printing would
    // inflate the payload 30–50% against the client's per-result token budget.
    return {
      content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(safe)}` }],
      structuredContent: safe,
    }
  } catch (err) {
    const hint = err instanceof SchemaMismatchError ? mismatchHint(err) : ''
    return { content: [{ type: 'text', text: `${errorText(err)}${hint}` }], isError: true }
  }
}

/** What an agent can do about a reply that departs from the schema, the client's own reload tried already. */
function mismatchHint(err: SchemaMismatchError): string {
  // A cause is the reload's failure — or, from a reload that succeeded, the new schema refusing the path.
  if (err.cause !== undefined && !(err.cause instanceof UnknownSchemaNameError)) {
    return '. The server could not reload the schema for it: run refresh_metadata for this connection later, then call again'
  }
  return '. If the base was just changed, run refresh_metadata for this connection, then call again; otherwise leave these fields out ($select)'
}
