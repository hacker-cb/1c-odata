---
'@1c-odata/cli': patch
---

`loadConfig` checks the config it is given the way the docs describe (#334).

- A `--config` (`configFile`) path that does not exist fails with `Config file not found: <path>`. c12 reports the path it looked for even when nothing is there, so a mistyped `1c-odata fetch --config ./typo.ts` ran on the targets of a `.1c-odatarc` in the project, or — with no rc file — failed with `must declare at least one target`. Without `--config`, a project whose targets come from a `.1c-odatarc` alone still loads; with neither a config file nor targets the error is `No 1c-odata.config.{ts,js,mjs} found in <cwd>`.
- A `NODE_ENV` set in `.env` / `.env.local` selects the `$production` / `$env.<name>` layer. c12 read `NODE_ENV` before it loaded those files, so only a `NODE_ENV` exported in the shell did. The files are now loaded first; a variable already set in the process environment still wins over both, and `.env.local` over `.env`.
- A target's `include` must be a list of non-empty strings (`[]` stays valid: no whitelist). `include: true` from an rc file or untyped JS passed, and the name filter took it for "no whitelist" — `1c-odata generate` emitted the whole base. Now `loadConfig` throws an `InvalidArgumentError` (`argument: 'include'`) naming the target, and the entry for a bad element.
