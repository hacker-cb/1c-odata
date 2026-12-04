---
'@1c-odata/client': minor
'@1c-odata/metadata': minor
---

A connection is checked by one set of rules wherever it enters — `validateConnection`, the `ODataV3Client` constructor, `fetchMetadataIndex` / `createDynamicClient` (#345). Four values passed and broke later without a word; each now throws an `InvalidArgumentError` naming the field:

- **Credentials in `baseUrl` at the constructor.** `new ODataV3Client({ baseUrl: 'http://u:p@host/…' })` was accepted, kept the URL with the password and handed it to the transport; only `validateConnection` refused it. The constructor now refuses it too (`argument: 'opts.baseUrl'`), with no part of the URL in the message.
- **A fixed UTC offset for `serverTimezone`.** Node's `Intl` takes `'+03:00'`, `'+0300'`, `'-05'` as zones, so they passed; but an offset ignores daylight saving, and a base in a zone with DST read its summer `Edm.DateTime` values an hour off. Now refused with a hint (`argument: 'serverTimezone'`, `'opts.serverTimezone'` at the constructor). IANA names pass as before, the fixed-offset `Etc/GMT-3` (UTC+3 — the sign inverted), `UTC` and `GMT` among them.
- **A `:` in the user name.** Basic auth sends `user:password` and the server splits it at the first `:` (RFC 7617), so such a user got a 401 naming nothing. `validateConnection` (`argument: 'auth.username'`), `BasicAuth` (`'username'`) and `parseConnectionUrl` — a `%3A` in the URL's user name (`'url'`) — now refuse it. A `:` in the password stays allowed.
- **An unchecked `shape`.** `int64Mode: 'BigInt'` (a typo in JSON) left Int64 a string with no error, and `fetchMetadataIndex` baked it into the index, which `parseMetadataIndex` then refused on the next load. `shape` is now checked by the rule `parseMetadataIndex` applies — an object, `int64Mode` one of `'number' | 'bigint' | 'string'`, `dateMode` one of `'date' | 'string'` (`argument: 'shape.int64Mode'` / `'shape.dateMode'`, `'opts.shape…'` at the constructor) — by `fetchMetadataIndex` before the download, with or without a `serverTimezone`.

Migration: write the zone of the 1С server by name (`'Europe/Moscow'`), not its offset; pass credentials as `auth` (or split a URL with `parseConnectionUrl`); a 1С user whose name holds a `:` cannot sign in over Basic auth — use another; fix a mistyped `shape` value.

MCP: a connection stored in the server's `config.json` is checked by these rules when it is used, so one with an offset `serverTimezone`, a `login` holding a `:` or a mistyped `shape` that loaded before is now refused with the field named — edit that entry in `config.json` (a zone name, a login without `:`, `int64Mode` / `dateMode` among the values above), or re-add the connection with `1c-odata-mcp add`.
