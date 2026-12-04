import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { mapWithConcurrency } from './concurrency.js'

/**
 * Write a single file, creating any missing parent directories. UTF-8 text mode.
 */
export async function writeOneFile(absolutePath: string, content: string): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true })
  await writeFile(absolutePath, content, 'utf8')
}

/**
 * Write every (path → content) entry under `rootDir` with bounded concurrency.
 * Paths are resolved with `node:path` so POSIX-style entries from codegen
 * work cross-platform. With 2000+ files (e.g. trade_v11.5) unbounded
 * `Promise.all` can hit OS file-handle limits (EMFILE) on Windows / CI.
 *
 * Every path is checked before any is written (#338): one that resolves outside
 * `rootDir` — `..`, an absolute path — refuses the whole map, nothing written.
 * Codegen never produces one (`generate` refuses a `$metadata` name that is not
 * a 1С identifier); this is the second line.
 */
const WRITE_CONCURRENCY = 64

export async function writeFiles(rootDir: string, files: Map<string, string>): Promise<void> {
  const root = resolve(rootDir)
  const entries = Array.from(files, ([relPath, content]): [string, string] => {
    const target = resolve(root, relPath)
    const inside = relative(root, target)
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new Error(`Refusing to write ${JSON.stringify(relPath)}: it resolves outside ${root} — nothing written`)
    }
    return [target, content]
  })
  await mapWithConcurrency(entries, WRITE_CONCURRENCY, ([target, content]) => writeOneFile(target, content))
}
