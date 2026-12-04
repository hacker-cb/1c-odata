import { assertTargetNames, type CodegenTarget, checkTarget } from '../config.js'

/**
 * Filter the targets map to a single target (when `filter` is set) or return
 * all entries. Throws when `filter` names an unknown target, and — as
 * `loadConfig` does — when `targets` is no map of usable target names or a
 * target fails `loadConfig`'s checks: a config handed to `runFetch` /
 * `runGenerate` from code passes no less, every target checked before any is
 * fetched or generated (#346). A target comes back with its `include`
 * normalized (a bare glob as a list of one), the config left unchanged.
 */
export function pickTargets(
  targets: Record<string, CodegenTarget>,
  filter: string | undefined,
): [string, CodegenTarget][] {
  assertTargetNames(targets)
  const all = Object.entries(targets).map(([name, target]): [string, CodegenTarget] => [
    name,
    checkTarget(name, target),
  ])
  if (filter === undefined) return all
  const found = all.find(([name]) => name === filter)
  if (!found) {
    throw new Error(`target "${filter}" not found in config`)
  }
  return [found]
}
