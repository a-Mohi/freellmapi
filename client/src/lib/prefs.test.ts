import { afterEach, describe, expect, it, vi } from 'vitest'
import { readBoolPref, writeBoolPref } from './prefs'

function stubStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map(Object.entries(initial))
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  })
  return store
}

afterEach(() => { vi.unstubAllGlobals() })

describe('readBoolPref', () => {
  it('defaults when the key is absent', () => {
    stubStorage()
    expect(readBoolPref('k')).toBe(true)
    expect(readBoolPref('k', false)).toBe(false)
  })

  it("reads '1' as true and anything else as false", () => {
    stubStorage({ a: '1', b: '0', c: 'yes' })
    expect(readBoolPref('a')).toBe(true)
    expect(readBoolPref('b')).toBe(false)
    expect(readBoolPref('c', true)).toBe(false)
  })

  it('falls back to the default when storage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked') },
      setItem: () => {},
      removeItem: () => {},
    })
    expect(readBoolPref('k')).toBe(true)
    expect(readBoolPref('k', false)).toBe(false)
  })
})

describe('writeBoolPref', () => {
  it("writes '1'/'0'", () => {
    const store = stubStorage()
    writeBoolPref('k', true)
    writeBoolPref('j', false)
    expect(store.get('k')).toBe('1')
    expect(store.get('j')).toBe('0')
  })

  it('swallows throwing storage', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => { throw new Error('quota') },
      removeItem: () => {},
    })
    expect(() => writeBoolPref('k', true)).not.toThrow()
  })
})
