import assert from "node:assert/strict"
import test from "node:test"

import { remember } from "../src/cache.mjs"

test("remember 不淘汰刚写入的 key，并按最新访问顺序淘汰", () => {
  const map = new Map()
  remember(map, "a", 1, 2)
  remember(map, "b", 2, 2)
  remember(map, "a", 3, 2)
  assert.deepEqual([...map.keys()], ["b", "a"])
  remember(map, "c", 4, 2)
  assert.deepEqual([...map.keys()], ["a", "c"])
  assert.equal(map.get("a"), 3)
})
