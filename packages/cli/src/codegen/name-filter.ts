import { InvalidArgumentError } from '@1c-odata/client'
import micromatch from 'micromatch'

export interface NameFilterOptions {
  include?: string[]
}

/**
 * Build an entity-name filter from a glob include list.
 *
 * Semantics:
 *   - undefined / empty include  → all entities pass
 *   - non-empty include          → name passes iff at least one glob in
 *                                  `include` matches it
 *
 * Glob syntax — micromatch (same as `.gitignore` / npm-style globs).
 *
 * `include` is checked by {@link normalizeInclude} first — the rule
 * `loadConfig` applies — so a programmatic `generate()` with `include: true`
 * throws rather than generating the whole base (#346).
 */
export function buildNameFilter(opts: NameFilterOptions): (name: string) => boolean {
  const include = normalizeInclude(opts.include) ?? []
  return (name: string) => {
    if (include.length > 0 && !micromatch.isMatch(name, include)) return false
    return true
  }
}

/**
 * The one rule for a target's `include`, wherever it enters — `loadConfig`,
 * `runGenerate`, `generate()` (#334, #346): absent, or a list of entity-type
 * names or globs — `[]` included: no whitelist, the whole base. Anything else
 * from an rc file or untyped JS would reach the name filter: `include: true`
 * has no `.length`, so the filter took it for no whitelist and generated the
 * whole base. A single glob as a bare string — what
 * `targets.<name>.include=Catalog_*` in an rc file gives — the filter always
 * took as that glob, so it is kept, as a list of one. A name with whitespace
 * at an end matches no entity type, so it is refused.
 *
 * Returns the list (a bare string as a list of one) or `undefined`; throws an
 * `InvalidArgumentError` (`argument: 'include'`) naming the bad element.
 */
export function normalizeInclude(include: unknown): string[] | undefined {
  if (include === undefined) return undefined
  if (typeof include === 'string') {
    assertIncludeName(include, 'include')
    return [include]
  }
  if (!Array.isArray(include)) {
    throw new InvalidArgumentError(
      'include must be a list of entity-type names or globs (e.g. ["Catalog_*"]; in .1c-odatarc: targets.<name>.include[]=Catalog_*)',
      { argument: 'include', received: include },
    )
  }
  for (let i = 0; i < include.length; i++) assertIncludeName(include[i], `include[${i}]`)
  return include
}

function assertIncludeName(name: unknown, label: string): void {
  if (typeof name !== 'string' || name === '' || name.trim() !== name) {
    throw new InvalidArgumentError(
      `${label} must be a non-empty string with no whitespace at its ends — an entity-type name or a glob`,
      { argument: 'include', received: name },
    )
  }
}
