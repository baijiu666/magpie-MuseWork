/** 有界 Map：重复写入移到队尾，超限淘汰最旧项，避免把刚写入的 key 自己删掉。 */
export function remember(map, key, value, limit = 64) {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}
