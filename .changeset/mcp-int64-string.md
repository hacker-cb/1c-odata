---
'@1c-odata/mcp': minor
---

The MCP server reads `Edm.Int64` as its decimal string (#316). It built each connection's client with the client's default `int64Mode: 'number'`, so a value past 2^53 reached the agent rounded, silently — `9007199254740993` read as `9007199254740992`, and two such keys as one — in `query`, `get_entity` and `register_query` alike, and nothing but a hand-edited `shape` in `config.json` could change it.

Now a connection reads `Edm.Int64` as `'string'` unless its stored `shape` sets `int64Mode`: the stored keys win one by one, so a `shape` of `{ "dateMode": "string" }` keeps the exact string, and `"int64Mode": "number"` brings the old rounding back. The descriptions of `filter` (`query`, `count`, `register_query`) and `condition` (`register_query`) say an Int64 is filtered as an unquoted number — 1С matches a quoted one against nothing. The library's `DEFAULT_SHAPE` is unchanged.

Migration: an agent or a host reading an Int64 field of a tool's answer as a JSON number now gets a string — `"123"`, not `123`. Add `"int64Mode": "number"` to the connection's `shape` in `config.json` — beside the keys it already has — to keep numbers.
