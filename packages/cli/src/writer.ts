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
 * `rootDir` — `..`, an absolute path — or holds a NUL byte refuses the whole map,
 * nothing written; so do two paths that differ by case or Unicode normalization
 * alone, one file on a case-insensitive file system (macOS, Windows) the parallel
 * writes would race for. Codegen never produces an escaping path (`generate` refuses a `$metadata`
 * name that is not a 1С identifier); this is the second line.
 */
const WRITE_CONCURRENCY = 64

export async function writeFiles(rootDir: string, files: Map<string, string>): Promise<void> {
  const root = resolve(rootDir)
  const byFolded = new Map<string, string>()
  const entries = Array.from(files, ([relPath, content]): [string, string] => {
    const target = resolve(root, relPath)
    const inside = relative(root, target)
    if (relPath.includes('\0')) {
      throw new Error(`Refusing to write ${JSON.stringify(relPath)}: a NUL byte in the path — nothing written`)
    }
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new Error(`Refusing to write ${JSON.stringify(relPath)}: it resolves outside ${root} — nothing written`)
    }
    // As a case- and normalization-insensitive file system (APFS, NTFS) sees it: `Й` and `И` + U+0306 are one name.
    const folded = inside.normalize('NFC').toLowerCase()
    const other = byFolded.get(folded)
    if (other !== undefined) {
      throw new Error(
        `Refusing to write ${JSON.stringify(other)} and ${JSON.stringify(relPath)}: one file on a case-insensitive file system — nothing written`,
      )
    }
    byFolded.set(folded, relPath)
    return [target, content]
  })
  await mapWithConcurrency(entries, WRITE_CONCURRENCY, ([target, content]) => writeOneFile(target, content))
}
