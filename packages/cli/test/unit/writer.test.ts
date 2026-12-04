import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFiles, writeOneFile } from '../../src/writer.js'

let tmp: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), '1c-odata-writer-'))
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

describe('writeOneFile', () => {
  it('writes a file, creating parent dirs', async () => {
    await writeOneFile(join(tmp, 'a/b/c.txt'), 'hello')
    expect(readFileSync(join(tmp, 'a/b/c.txt'), 'utf8')).toBe('hello')
  })

  it('overwrites existing file', async () => {
    await writeOneFile(join(tmp, 'x.txt'), 'old')
    await writeOneFile(join(tmp, 'x.txt'), 'new')
    expect(readFileSync(join(tmp, 'x.txt'), 'utf8')).toBe('new')
  })

  it('preserves cyrillic in path and content', async () => {
    await writeOneFile(join(tmp, 'каталоги/Номенклатура.ts'), 'export interface X {}')
    expect(readFileSync(join(tmp, 'каталоги/Номенклатура.ts'), 'utf8')).toBe('export interface X {}')
  })
})

describe('writeFiles (Map -> dir)', () => {
  it('writes every Map entry under root', async () => {
    const files = new Map<string, string>([
      ['catalogs/Валюты.ts', 'a'],
      ['documents/РТУ.ts', 'b'],
      ['index.ts', 'c'],
      ['__metadata.json', '{}'],
    ])
    await writeFiles(tmp, files)
    expect(readFileSync(join(tmp, 'catalogs/Валюты.ts'), 'utf8')).toBe('a')
    expect(readFileSync(join(tmp, 'documents/РТУ.ts'), 'utf8')).toBe('b')
    expect(readFileSync(join(tmp, 'index.ts'), 'utf8')).toBe('c')
    expect(readFileSync(join(tmp, '__metadata.json'), 'utf8')).toBe('{}')
  })
})

// #338: a path that resolves outside the root refuses the whole map before anything is written.
describe('writeFiles — every path stays under the root', () => {
  it.each([['../escape.ts'], ['catalogs/../../escape.ts'], ['/tmp/abs.ts'], ['.'], ['']])(
    'refuses %j and writes nothing',
    async (bad) => {
      const root = join(tmp, 'out')
      const files = new Map<string, string>([
        ['catalogs/Валюты.ts', 'a'],
        [bad, 'x'],
      ])
      await expect(writeFiles(root, files)).rejects.toThrow(/outside .* nothing written/)
      expect(existsSync(root)).toBe(false)
      expect(existsSync(join(tmp, 'escape.ts'))).toBe(false)
    },
  )

  it('refuses a path with a NUL byte, and two paths that differ by case alone — nothing written', async () => {
    const root = join(tmp, 'out')
    await expect(
      writeFiles(
        root,
        new Map([
          ['a.ts', 'a'],
          ['b\u0000.ts', 'b'],
        ]),
      ),
    ).rejects.toThrow(/a NUL byte in the path — nothing written/)
    // `Й` and `И` + U+0306: one name to a normalization-insensitive file system.
    await expect(
      writeFiles(
        root,
        new Map([
          ['catalogs/Й.ts', 'a'],
          ['catalogs/И\u0306.ts', 'b'],
        ]),
      ),
    ).rejects.toThrow(/case-insensitive file system — nothing written/)
    await expect(
      writeFiles(
        root,
        new Map([
          ['catalogs/Index.ts', 'a'],
          ['catalogs/index.ts', 'b'],
        ]),
      ),
    ).rejects.toThrow(/case-insensitive file system — nothing written/)
    expect(existsSync(root)).toBe(false)
  })

  it.each([['catalogs/CON.ts'], ['catalogs/nul.d.ts'], ['COM1/x.ts'], ['catalogs/AUX .ts'], ['catalogs/CONIN$.ts']])(
    'refuses %j, a Windows device name — nothing written',
    async (bad) => {
      const root = join(tmp, 'out')
      await expect(
        writeFiles(
          root,
          new Map([
            ['a.ts', 'a'],
            [bad, 'b'],
          ]),
        ),
      ).rejects.toThrow(/a Windows device name — nothing written/)
      expect(existsSync(root)).toBe(false)
    },
  )

  it('keeps names that only start like a device', async () => {
    await writeFiles(
      tmp,
      new Map([
        ['catalogs/CONТрагенты.ts', 'a'],
        ['catalogs/Console.ts', 'b'],
        ['catalogs/CON report.ts', 'c'],
        ['catalogs/COM0.ts', 'd'],
        ['catalogs/LPT0.ts', 'e'],
      ]),
    )
    expect(readFileSync(join(tmp, 'catalogs/Console.ts'), 'utf8')).toBe('b')
  })

  it('writes __metadata.json last, and not at all where another write failed — the old one gone', async () => {
    const root = join(tmp, 'out')
    await writeFiles(root, new Map([['__metadata.json', '{"fresh":"old"}']]))
    // `catalogs` exists as a file: every write under it fails.
    await writeFiles(root, new Map([['catalogs', 'not a directory']]))
    await expect(
      writeFiles(
        root,
        new Map([
          ['__metadata.json', '{"fresh":true}'],
          ['catalogs/Валюты.ts', 'a'],
        ]),
      ),
    ).rejects.toThrow()
    expect(existsSync(join(root, '__metadata.json'))).toBe(false)
  })

  it('keeps a name that only starts with two dots', async () => {
    await writeFiles(tmp, new Map([['..x.ts', 'a']]))
    expect(readFileSync(join(tmp, '..x.ts'), 'utf8')).toBe('a')
  })
})
