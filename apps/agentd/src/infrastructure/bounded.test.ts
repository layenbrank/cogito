/**
 * 有界集合：淘汰顺序、刷新语义、上限为 0 的边界。
 */
import { describe, expect, it } from 'vitest'

import { BoundedKeySet, BoundedMap } from '@/infrastructure/bounded'

describe('BoundedMap', function () {
  it('超过上限时淘汰最早写入的键', function () {
    const map = new BoundedMap<string, number>(2)
    map.set('a', 1)
    map.set('b', 2)
    map.set('c', 3)

    expect(map.size).toBe(2)
    expect(map.has('a')).toBe(false)
    expect(map.keys()).toEqual(['b', 'c'])
  })

  it('重写已存在的键会把它移到最新位置（真 LRU，不是「首次插入」淘汰）', function () {
    const map = new BoundedMap<string, number>(2)
    map.set('a', 1)
    map.set('b', 2)
    // 刷新 a → b 变成最旧的
    map.set('a', 10)
    map.set('c', 3)

    expect(map.has('b')).toBe(false)
    expect(map.get('a')).toBe(10)
    expect(map.keys()).toEqual(['a', 'c'])
  })

  it('上限为 0 时一次也不留（不抛、不无限增长）', function () {
    const map = new BoundedMap<string, number>(0)
    map.set('a', 1)
    expect(map.size).toBe(0)
    expect(map.get('a')).toBeUndefined()
  })
})

describe('BoundedKeySet', function () {
  it('重复 add 同一个键不会撑大集合，且会刷新位置', function () {
    const set = new BoundedKeySet(2)
    set.add('a')
    set.add('b')
    set.add('a')
    set.add('c')

    expect(set.size).toBe(2)
    expect(set.has('a')).toBe(true)
    expect(set.has('b')).toBe(false)
  })

  it('delete 之后可以重新加入', function () {
    const set = new BoundedKeySet(2)
    set.add('a')
    set.delete('a')
    set.add('a')

    expect(set.has('a')).toBe(true)
    expect(set.size).toBe(1)
  })
})
