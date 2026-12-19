// 全文派生数据只保留最近几个版本，不能依赖历史节点何时被 GC 来控制缓存容量。
export class RecentCache<K, V> extends Map<K, V> {
  constructor(private readonly capacity: number) { super(); }
  override set(key: K, value: V): this {
    super.delete(key);
    super.set(key, value);
    while (this.size > this.capacity) super.delete(this.keys().next().value!);
    return this;
  }
}
