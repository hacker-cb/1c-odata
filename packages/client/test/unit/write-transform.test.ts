import { InvalidArgumentError } from '@1c-odata/client'
import { describe, expect, it } from 'vitest'
import { OneCDateTime } from '../../src/one-c-datetime.js'
import type { EntitySchema, MetadataIndex } from '../../src/validate.js'
import { serializeWriteBody, splitValueStorages, transformToWire } from '../../src/write-transform.js'

const TZ = 'Europe/Moscow'

const documentX: EntitySchema = {
  properties: {
    Ref_Key: { type: 'Edm.Guid', nullable: false },
    Date: { type: 'Edm.DateTime', nullable: true },
    Сумма: { type: 'Edm.Double', nullable: true },
    Товары: { type: 'Collection(StandardODATA.Document_X_Товары_RowType)', nullable: true },
  },
}

const documentXTovary: EntitySchema = {
  properties: {
    LineNumber: { type: 'Edm.Int64', nullable: false },
    ДатаОтгрузки: { type: 'Edm.DateTime', nullable: true },
  },
}

const baseMetadata: MetadataIndex = {
  schemaNamespace: 'StandardODATA',
  schemas: {
    Document_X: documentX,
    Document_X_Товары_RowType: documentXTovary,
  },
  entitySetToType: { Document_X: 'Document_X' },
}

describe('transformToWire — by the declared types (#368)', () => {
  it('converts Date instance to ISO in server tz', () => {
    const out = transformToWire({ Date: new Date('2025-03-15T12:00:00Z') }, documentX, TZ, baseMetadata)
    // 12:00 UTC + 3h Moscow = 15:00 local
    expect(out.Date).toBe('2025-03-15T15:00:00')
  })

  it('converts null to ONEC_EMPTY_DATE sentinel', () => {
    const out = transformToWire({ Date: null }, documentX, TZ, baseMetadata)
    expect(out.Date).toBe('0001-01-01T00:00:00')
  })

  it('omits undefined fields from output', () => {
    const out = transformToWire({ Date: undefined, Сумма: 100 }, documentX, TZ, baseMetadata)
    expect(out).not.toHaveProperty('Date')
    expect(out.Сумма).toBe(100)
  })

  it('passes through string DateTime value (user already formatted)', () => {
    const out = transformToWire({ Date: '2025-03-15T15:00:00' }, documentX, TZ, baseMetadata)
    expect(out.Date).toBe('2025-03-15T15:00:00')
  })

  it('writes a number and a GUID as they are, and a OneCDateTime as its wire text', () => {
    const out = transformToWire(
      { Сумма: 100, Ref_Key: '00000000-0000-0000-0000-0000000000a1', Date: OneCDateTime.of(2025, 3, 15, 15) },
      documentX,
      TZ,
      baseMetadata,
    )
    expect(out).toEqual({ Сумма: 100, Ref_Key: '00000000-0000-0000-0000-0000000000a1', Date: '2025-03-15T15:00:00' })
  })

  it('refuses a value of another kind than its type takes, by its path', () => {
    const refused = (body: Record<string, unknown>) => {
      try {
        transformToWire(body, documentX, TZ, baseMetadata)
      } catch (e) {
        return e as InvalidArgumentError
      }
      throw new Error('expected a refusal')
    }
    expect(refused({ Сумма: 'abc' }).argument).toBe('Сумма')
    expect(refused({ Ref_Key: 'guid' }).argument).toBe('Ref_Key')
    expect(refused({ Товары: [{ LineNumber: 1 }, { LineNumber: 1.5 }] }).argument).toBe('Товары[1].LineNumber')
    expect(refused({ Date: '2025-03-15' }).argument).toBe('Date')
  })

  it('recurses into tabular array, converting nested DateTime fields', () => {
    const out = transformToWire(
      {
        Date: new Date('2025-03-15T12:00:00Z'),
        Товары: [
          { LineNumber: 1, ДатаОтгрузки: new Date('2025-03-16T09:00:00Z') },
          { LineNumber: 2, ДатаОтгрузки: null },
        ],
      },
      documentX,
      TZ,
      baseMetadata,
    )
    expect(out.Date).toBe('2025-03-15T15:00:00')
    const rows = out.Товары as Record<string, unknown>[]
    expect(rows[0]?.ДатаОтгрузки).toBe('2025-03-16T12:00:00')
    expect(rows[1]?.ДатаОтгрузки).toBe('0001-01-01T00:00:00')
    // LineNumber is an Edm.Int64: its decimal string.
    expect(rows.map((r) => r.LineNumber)).toEqual(['1', '2'])
  })
})

describe('splitValueStorages — a storage read back is written by its halves (#293)', () => {
  const withVs: EntitySchema = {
    properties: {
      Ref_Key: { type: 'Edm.Guid', nullable: false },
      Файл: { type: 'Edm.Stream', nullable: true },
      Файл_Base64Data: { type: 'Edm.Binary', nullable: true },
      Файл_Type: { type: 'Edm.String', nullable: true },
      Товары: { type: 'Collection(StandardODATA.Строка)', nullable: true },
    },
    valueStorages: ['Файл'],
  }
  const index: MetadataIndex = {
    ...baseMetadata,
    schemas: { ...baseMetadata.schemas, Строка: { properties: {}, valueStorages: ['Скан'] } },
  }
  const split = (body: Record<string, unknown>) => splitValueStorages(body, withVs, index)

  it('splits a grouped ValueStorage object back into the two wire halves', () => {
    expect(split({ Ref_Key: 'g', Файл: { contentType: 'image/png', base64Data: 'aGk=' } })).toEqual({
      Ref_Key: 'g',
      Файл_Type: 'image/png',
      Файл_Base64Data: 'aGk=',
    })
  })

  it('writes a null storage as `_Base64Data: null`, `_Type` left out', () => {
    expect(split({ Файл: null })).toEqual({ Файл_Base64Data: null })
  })

  it('lets each half the payload sets win, the other taken from the grouped value', () => {
    const stale = { contentType: 'image/png', base64Data: 'b2xk' }
    expect(split({ Файл: stale, Файл_Base64Data: 'bmV3' })).toEqual({ Файл_Type: 'image/png', Файл_Base64Data: 'bmV3' })
    expect(split({ Файл: stale, Файл_Type: 'image/jpeg' })).toEqual({
      Файл_Type: 'image/jpeg',
      Файл_Base64Data: 'b2xk',
    })
    expect(split({ Файл: null, Файл_Type: 'image/jpeg' })).toEqual({ Файл_Type: 'image/jpeg', Файл_Base64Data: null })
  })

  it('reads a half set to undefined as not set — the grouped value is not lost to it', () => {
    const out = split({ Файл: { contentType: 'image/png', base64Data: 'bmV3' }, Файл_Base64Data: undefined })
    expect(out).toEqual({ Файл_Type: 'image/png', Файл_Base64Data: 'bmV3' })
  })

  it('splits a storage of a tabular row too', () => {
    expect(split({ Товары: [{ Скан: { contentType: 'image/png', base64Data: 'aGk=' } }, { Скан: null }, 5] })).toEqual({
      Товары: [{ Скан_Type: 'image/png', Скан_Base64Data: 'aGk=' }, { Скан_Base64Data: null }, 5],
    })
  })

  it('leaves halves alone, and any other value under the base, as they came', () => {
    expect(split({ Файл_Type: 'image/png', Файл_Base64Data: 'aGk=' })).toEqual({
      Файл_Type: 'image/png',
      Файл_Base64Data: 'aGk=',
    })
    expect(split({ Файл: '' })).toEqual({ Файл: '' })
  })

  it('leaves what serializes itself as it serializes; splits own enumerable fields, each read once', () => {
    const cached = { contentType: 'image/png', base64Data: 'b2xk' }
    // toJSON leaves the cached storage out: nothing to split, the body goes as it came.
    const onlyComment = { Комментарий: 'x', Файл: cached, toJSON: () => ({ Комментарий: 'x' }) }
    expect(split(onlyComment)).toBe(onlyComment)
    // A body that serializes itself goes as it serializes, whatever its toJSON returns.
    const withFile = { toJSON: () => ({ Файл: cached }) }
    expect(split(withFile)).toBe(withFile)
    // So does a value under the base that serializes itself: it is no grouped storage.
    const raw = { contentType: 'image/png', base64Data: 'aGk=', toJSON: () => 'raw' }
    const withRaw = { Файл: raw }
    expect(split(withRaw)).toBe(withRaw)
    // A non-enumerable storage is never sent, so never split.
    const hidden = Object.defineProperty({ Комментарий: 'x' }, 'Файл', { value: cached, enumerable: false })
    expect(split(hidden)).toBe(hidden)
    // A getter is read once.
    let reads = 0
    const once = {
      Файл: cached,
      get Файл_Base64Data() {
        reads++
        return reads === 1 ? 'bmV3' : undefined
      },
    }
    expect(split(once)).toEqual({ Файл_Type: 'image/png', Файл_Base64Data: 'bmV3' })
    expect(reads).toBe(1)
  })

  it('returns a body nothing changes in as it came — itself, its prototype included', () => {
    class Row {
      Ref_Key = 'g'
      toJSON() {
        return { Ref_Key: 'from toJSON' }
      }
    }
    const row = new Row()
    expect(splitValueStorages(row as unknown as Record<string, unknown>, withVs, index)).toBe(row)
    const rows = { Товары: [{ LineNumber: 1 }] }
    expect(split(rows)).toBe(rows)
  })
})

describe('transformToWire — leaves ValueStorages to splitValueStorages', () => {
  it('passes a grouped value through untouched', () => {
    const schema: EntitySchema = {
      properties: { Файл: { type: 'Edm.Stream', nullable: true } },
      valueStorages: ['Файл'],
    }
    const grouped = { contentType: 'image/png', base64Data: 'aGk=' }
    expect(transformToWire({ Файл: grouped }, schema, TZ, baseMetadata)).toEqual({ Файл: grouped })
  })
})

describe('transformToWire — a body that serializes itself', () => {
  it('is what its toJSON returns, read once and written by the schema as any body', () => {
    let calls = 0
    const obj = {
      Date: new Date('2025-03-15T12:00:00Z'),
      toJSON: () => {
        calls++
        return { Date: new Date('2025-03-15T12:00:00Z') }
      },
    }
    expect(transformToWire(obj, documentX, TZ, baseMetadata)).toEqual({ Date: '2025-03-15T15:00:00' })
    expect(calls).toBe(1)
  })
})

describe('transformToWire — fields missing from the schema', () => {
  // 0.14 (#367): no type is guessed for a field the schema does not declare — it is left as given, and
  // `serializeWriteBody` refuses it by its path.
  it('leaves an undeclared field as given — a Date is not converted', () => {
    const when = new Date('2025-03-15T12:00:00Z')
    const out = transformToWire({ НоваяДата: when, НовоеЧисло: 5 }, documentX, TZ, baseMetadata)
    expect(out.НоваяДата).toBe(when)
    expect(out.НовоеЧисло).toBe(5)
  })

  it('does NOT sentinel null in an undeclared field', () => {
    const out = transformToWire({ НоваяДата: null }, documentX, TZ, baseMetadata)
    expect(out.НоваяДата).toBeNull()
  })
})

describe('serializeWriteBody', () => {
  const serialize = (body: unknown) => serializeWriteBody(body, documentX, baseMetadata)
  /** The `InvalidArgumentError` serializing `body` throws. */
  const refusal = (body: unknown): InvalidArgumentError => {
    try {
      serialize(body)
    } catch (e) {
      if (e instanceof InvalidArgumentError) return e
      throw e
    }
    throw new Error('expected a refusal')
  }

  it('serializes bigint values as decimal strings via JSON.stringify', () => {
    const schema: EntitySchema = {
      properties: { BigNum: { type: 'Edm.Int64', nullable: true }, N: { type: 'Edm.Int64', nullable: true } },
    }
    expect(serializeWriteBody({ BigNum: 123456789012345678901234n, N: 1 }, schema, baseMetadata)).toBe(
      '{"BigNum":"123456789012345678901234","N":1}',
    )
  })

  it('writes the declared fields at any depth, an undefined field left out as JSON leaves it', () => {
    expect(serialize({ Ref_Key: 'g', Нет: undefined, Товары: [{ LineNumber: 1, ДатаОтгрузки: null }] })).toBe(
      '{"Ref_Key":"g","Товары":[{"LineNumber":1,"ДатаОтгрузки":null}]}',
    )
  })

  it('refuses a field the schema does not declare, naming its path', () => {
    expect(refusal({ Нет: 1 }).argument).toBe('Нет')
    expect(refusal({ Товары: [{ LineNumber: 1 }, { Нет: 1 }] }).argument).toBe('Товары[1].Нет')
    expect(refusal({ 'odata.metadata': 'x' }).message).toMatch(/protocol annotation/)
  })

  it('checks what is sent: a toJSON result, never the fields it hides', () => {
    expect(serialize({ toJSON: () => ({ Сумма: 1 }), Нет: 1 })).toBe('{"Сумма":1}')
    expect(refusal({ toJSON: () => ({ Нет: 1 }) }).argument).toBe('Нет')
  })

  it('refuses a value whose form does not fit its declared type', () => {
    expect(refusal({ Сумма: { a: 1 } }).message).toMatch(/expected a value of Edm\.Double, got an object/)
    expect(refusal({ Товары: { LineNumber: 1 } }).argument).toBe('Товары')
    expect(refusal({ Товары: [[1]] }).argument).toBe('Товары[0]')
  })
})

describe('transformToWire — a `__proto__` key is written as the payload’s own field (#275)', () => {
  it('keeps the field and the Object prototype, at the top and in a tabular row', () => {
    const body = JSON.parse('{"__proto__":{"x":1},"Сумма":1,"Товары":[{"__proto__":{"y":1},"LineNumber":1}]}')
    const out = transformToWire(body, documentX, TZ, baseMetadata)
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.keys(out)).toEqual(['__proto__', 'Сумма', 'Товары'])
    expect((out as { x?: unknown }).x).toBeUndefined()
    const row = (out.Товары as Record<string, unknown>[])[0] as Record<string, unknown>
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
    expect((row as { y?: unknown }).y).toBeUndefined()
    // LineNumber is an Edm.Int64: its decimal string (#368).
    expect(JSON.stringify(out)).toBe(
      '{"__proto__":{"x":1},"Сумма":1,"Товары":[{"__proto__":{"y":1},"LineNumber":"1"}]}',
    )
  })
})

describe('splitValueStorages — a ValueStorage base named `__proto__` (#275)', () => {
  const schema: EntitySchema = {
    properties: {
      __proto___Base64Data: { type: 'Edm.Binary', nullable: true },
      __proto___Type: { type: 'Edm.String', nullable: true },
    },
    valueStorages: ['__proto__'],
  }

  it('wire halves alone pass through, the accessor never read as the grouped value', () => {
    const out = splitValueStorages({ __proto___Type: 'text/plain', __proto___Base64Data: 'QQ==' }, schema, baseMetadata)
    expect(out).toEqual({ __proto___Type: 'text/plain', __proto___Base64Data: 'QQ==' })
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
  })

  it('a grouped value under an own `__proto__` key splits into the halves', () => {
    const body = JSON.parse('{"__proto__":{"contentType":"text/plain","base64Data":"QQ=="}}')
    const out = splitValueStorages(body, schema, baseMetadata)
    expect(out).toEqual({ __proto___Type: 'text/plain', __proto___Base64Data: 'QQ==' })
    expect(Object.hasOwn(out, '__proto__')).toBe(false)
  })
})
