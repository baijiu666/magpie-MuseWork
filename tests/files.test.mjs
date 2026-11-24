import assert from "node:assert/strict"
import test from "node:test"

import { SSELines } from "../src/files.mjs"

test("SSELines 处理 CRLF、分片、多行 data 与无末尾空行", () => {
  const parser = new SSELines()
  assert.deepEqual(parser.push("event: first\r\ndata: one\r\n\r"), [])
  assert.deepEqual(parser.push("\nevent: second\ndata: two\ndata: lines\n\n"), [
    { event: "first", data: "one" },
    { event: "second", data: "two\nlines" },
  ])
  assert.deepEqual(parser.push("event: final\ndata: end"), [])
  assert.deepEqual(parser.finish(), [{ event: "final", data: "end" }])
  assert.deepEqual(parser.finish(), [])
})

test("SSELines.finish 不丢只有换行/未知尾字段结束的事件", () => {
  const withNewline = new SSELines()
  assert.deepEqual(withNewline.push("event: one\ndata: 1\n"), [])
  assert.deepEqual(withNewline.finish(), [{ event: "one", data: "1" }])

  const unknownTail = new SSELines()
  assert.deepEqual(unknownTail.push("event: two\ndata: 2\nunknown: field"), [])
  assert.deepEqual(unknownTail.finish(), [{ event: "two", data: "2" }])
})
