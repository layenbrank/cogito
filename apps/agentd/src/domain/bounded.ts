/**
 * 有界集合：进程级「只记住最近 N 个 key」的唯一实现。
 *
 * ## 为什么需要
 *
 * agentd 是**长驻**侧车：有些映射的键是外部给的（goose session id、thread id），
 * 用裸 `Map` / `Set` 就会随使用时长无限增长，且没有任何一处会想到去删它。
 * 这类表本质上都是**缓存**，不是状态：丢了顶多下次重算（重建会话、重发一次硬禁用）。
 *
 * ## 为什么手写而不是引 `lru-cache`
 *
 * 只需要「插入顺序淘汰」这一条语义，`Map` 天然按插入顺序迭代，十几行就够；
 * 引入依赖反而多一份 SEA 打包与供应链成本（见 ADR D9）。
 */

/**
 * 有界 Map：超过 `limit` 时淘汰最早写入的键。
 *
 * 用 class 而不是工厂函数：这类「带状态的对象」在 TS 里构造器就是最具体的创建动作，
 * `create` 只是泛化动词的同义反复。
 */
class BoundedMap<K, V> {
  private readonly items = new Map<K, V>()
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  set(key: K, value: V): void {
    // 先删再插：`Map.set` 不会移动已存在键的位置，
    // 不删的话「刚写过」的键仍会被当成最旧的先淘汰。
    this.items.delete(key)
    this.items.set(key, value)
    this.evictOldest()
  }

  get(key: K): V | undefined {
    return this.items.get(key)
  }

  has(key: K): boolean {
    return this.items.has(key)
  }

  delete(key: K): boolean {
    return this.items.delete(key)
  }

  /** 从旧到新 */
  keys(): K[] {
    return [...this.items.keys()]
  }

  get size(): number {
    return this.items.size
  }

  clear(): void {
    this.items.clear()
  }

  private evictOldest(): void {
    while (this.items.size > this.limit) {
      const oldest = this.items.keys().next()
      if (oldest.done) return
      this.items.delete(oldest.value)
    }
  }
}

/** 有界键集：只记得最近 N 个 key（内部就是 `BoundedMap<string, true>`） */
class BoundedKeySet {
  private readonly items: BoundedMap<string, true>

  constructor(limit: number) {
    this.items = new BoundedMap<string, true>(limit)
  }

  add(key: string): void {
    this.items.set(key, true)
  }

  has(key: string): boolean {
    return this.items.has(key)
  }

  delete(key: string): boolean {
    return this.items.delete(key)
  }

  get size(): number {
    return this.items.size
  }

  clear(): void {
    this.items.clear()
  }
}

export { BoundedKeySet, BoundedMap }
