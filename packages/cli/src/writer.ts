import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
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
 * writes would race for; and a segment Windows takes for a device (`CON`, `NUL`,
 * `COM1`, … with any extension). Codegen never produces an escaping path
 * (`generate` refuses a `$metadata` name that is not a 1С identifier); this is
 * the second line.
 *
 * A root `__metadata.json` — the cache marker `1c-odata generate` reads to skip
 * an up-to-date target — is removed first where other files are written, and
 * written last, once every other file has landed, through a temporary file
 * renamed over it: a write that failed leaves no marker over an incomplete set,
 * and none half written; written alone, it replaces the old one whole.
 */
const WRITE_CONCURRENCY = 64
const CACHE_MARKER = '__metadata.json'
/**
 * A name Windows opens as a device whatever its extension: `CON`, `con.ts`, `COM1.d.ts`, `NUL .ts`, `CONIN$` — not `CON report.ts`.
 * The one rule for it: `config.ts` refuses a target name it matches, as a target's files are written past it.
 */
export const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])[ .]*(?:\..*)?$/i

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
    if (inside.split(sep).some((segment) => WINDOWS_DEVICE.test(segment))) {
      throw new Error(`Refusing to write ${JSON.stringify(relPath)}: a Windows device name — nothing written`)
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
  const marker = resolve(root, CACHE_MARKER)
  const markerContent = files.get(CACHE_MARKER)
  const others = entries.filter(([target]) => target !== marker)
  // Where other files are written, the previous marker goes first: a write failing below leaves none, never one over
  // files half replaced. A marker written alone (`--metadata-only`) replaces the old one only once it is whole.
  if (markerContent !== undefined && others.length > 0) await rm(marker, { force: true })
  await mapWithConcurrency(others, WRITE_CONCURRENCY, ([target, content]) => writeOneFile(target, content))
  if (markerContent !== undefined) {
    // Whole or not at all: a reader (`loadMetadataIndex`) never meets a truncated one.
    // Its own name per call: two `writeFiles` on one target in one process never share it.
    const partial = `${marker}.${randomUUID()}.tmp`
    try {
      await writeOneFile(partial, markerContent)
      await rename(partial, marker)
    } catch (e) {
      await rm(partial, { force: true })
      throw e
    }
  }
}
