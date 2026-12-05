import { SchemaMismatchError } from '@1c-odata/client'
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
 *   source (#377): such a reply has already made the client reload the schema
 *   once — or fail to, or find it reloaded within the last minute — so the way
 *   on is an explicit `refresh_metadata` where the base was just changed, or
 *   leaving the fields out where the base's schema never declares them.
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
    const hint =
      err instanceof SchemaMismatchError
        ? '. The reply departs from the schema even after the server reloaded it (at most once a minute): if the base was just changed, run refresh_metadata for this connection, then call again; otherwise leave these fields out ($select)'
        : ''
    return { content: [{ type: 'text', text: `${errorText(err)}${hint}` }], isError: true }
  }
}
