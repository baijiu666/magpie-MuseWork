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
