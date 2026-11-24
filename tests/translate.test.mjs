import assert from "node:assert/strict"
import test from "node:test"

import { MuseTranslator } from "../src/translate.mjs"

function sse(event, data, id = 1) {
  return `id:${id}\nevent:${event}\ndata:${JSON.stringify(data)}\n\n`
}

function toolCallFrames(translator) {
  const frames = []
  frames.push(...translator.push(sse("component.start", {
    component_type: "tool_call", id: "tc1",
    payload: { tool_name: "web_search", tool_call_group_id: "call-1" },
  }, 1)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "tool_call", id: "tc1",
    payload: { content: '{"type":"info","time":"day"}' },
  }, 2)))
  frames.push(...translator.push(sse("component.end", {
    component_type: "tool_call", id: "tc1",
    payload: { response: "search results" },
  }, 3)))
  frames.push(...translator.push(sse("session.idle", { session_id: "s1" }, 4)))
  return frames
}

test("tool_call 直接输出标准 tool_calls", () => {
  const translator = new MuseTranslator("m")
  const joined = toolCallFrames(translator).join("")
  assert.match(joined, /"tool_calls":\[\{"index":0,"id":"call-1","type":"function"/)
  assert.match(joined, /"name":"web_search"/)
  assert.match(joined, /"arguments":"\{\\"type\\":\\"info\\",\\"time\\":\\"day\\"\}"/)
  assert.doesNotMatch(joined, /reasoning_content/)
})

test("collect 模式直接累积工具调用，已执行工具不伪装成待客户端执行", () => {
  const translator = new MuseTranslator("m", { collect: true })
  toolCallFrames(translator)

  const folded = translator.toCompletion()
  const calls = folded.choices[0].message.tool_calls
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, "call-1")
  assert.equal(calls[0].function.name, "web_search")
  assert.equal(calls[0].function.arguments, '{"type":"info","time":"day"}')
  assert.equal(folded.choices[0].finish_reason, "stop")
  assert.equal(folded.choices[0].message.content, null)
})

test("同一 group 的多个工具调用使用不同 id，并各自保留参数", () => {
  const translator = new MuseTranslator("m", { collect: true })
  translator.push(sse("component.start", {
    component_type: "tool_call", id: "tc1", payload: { tool_name: "web_search", tool_call_group_id: "call-1" },
  }, 1))
  translator.push(sse("component.start", {
    component_type: "tool_call", id: "tc2", payload: { tool_name: "read_file", tool_call_group_id: "call-1" },
  }, 2))
  translator.push(sse("component.content", {
    component_type: "tool_call", id: "tc1", payload: { content: '{"query":"x"}' },
  }, 3))
  translator.push(sse("component.content", {
    component_type: "tool_call", id: "tc2", payload: { content: '{"path":"a.txt"}' },
  }, 4))
  translator.push(sse("session.idle", {}, 5))

  const calls = translator.toCompletion().choices[0].message.tool_calls
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((call) => call.id), ["call-1", "call-1#1"])
  assert.deepEqual(calls.map((call) => call.function.arguments), ['{"query":"x"}', '{"path":"a.txt"}'])
})

test("同一 group 结束后再复用也不会产生重复 tool id", () => {
  const translator = new MuseTranslator("m", { collect: true })
  for (const [id, index] of [["tc1", 1], ["tc2", 4]]) {
    translator.push(sse("component.start", {
      component_type: "tool_call", id, payload: { tool_name: "web_search", tool_call_group_id: "g1" },
    }, index))
    translator.push(sse("component.content", {
      component_type: "tool_call", id, payload: { content: "{}" },
    }, index + 1))
    translator.push(sse("component.end", {
      component_type: "tool_call", id, payload: { tool_call_group_id: "g1" },
    }, index + 2))
  }
  translator.push(sse("session.idle", {}, 9))
  assert.deepEqual(
    translator.toCompletion().choices[0].message.tool_calls.map((call) => call.id),
    ["g1", "g1#1"],
  )
})

test("新 reply 的 component.end 不会因上一条 reply 已有增量而被丢弃", () => {
  const translator = new MuseTranslator("m", { collect: true })
  translator.push(sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: "第一" },
  }, 1))
  translator.push(sse("component.end", {
    component_type: "reply", id: "r2", payload: { content: "第二" },
  }, 2))
  translator.push(sse("session.idle", {}, 3))
  assert.equal(translator.toCompletion().choices[0].message.content, "第一第二")
})

test("对象形式的工具参数序列化后透传，不丢内容", () => {
  const translator = new MuseTranslator("m", { collect: true })
  translator.push(sse("component.start", {
    component_type: "tool_call", id: "tc1", payload: { tool_name: "web_search", tool_call_group_id: "call-1" },
  }, 1))
  translator.push(sse("component.content", {
    component_type: "tool_call", id: "tc1", payload: { content: { type: "info", time: "day" } },
  }, 2))
  translator.push(sse("session.idle", {}, 3))
  assert.equal(
    translator.toCompletion().choices[0].message.tool_calls[0].function.arguments,
    '{"type":"info","time":"day"}',
  )
})

test("reply 流：role → content → finish → [DONE]", () => {
  const translator = new MuseTranslator("deepseek-v4-1-flash")
  const frames = []
  frames.push(...translator.push(sse("component.start", {
    component_type: "reply", id: "r1",
  }, 1)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: "Hi" },
  }, 2)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: " there" },
  }, 3)))
  frames.push(...translator.push(sse("component.end", {
    component_type: "reply", id: "r1", payload: { content: "Hi there" },
  }, 4)))
  frames.push(...translator.push(sse("run.end", { run_id: "run1" }, 5)))
  frames.push(...translator.push(sse("session.idle", { session_id: "s1" }, 6)))

  const joined = frames.join("")
  assert.match(joined, /"role":"assistant"/)
  assert.match(joined, /"content":"Hi"/)
  assert.match(joined, /"content":" there"/)
  assert.match(joined, /"finish_reason":"stop"/)
  assert.match(joined, /data: \[DONE\]/)
  assert.equal(translator.done, true)
})

test("reasoning 增量走 reasoning_content，不是正文", () => {
  const translator = new MuseTranslator("deepseek-v4-1-flash")
  const frames = []
  frames.push(...translator.push(sse("component.start", { component_type: "reasoning", id: "t1" }, 1)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "reasoning", id: "t1", payload: { delta: "想一想" },
  }, 2)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: "答案" },
  }, 3)))
  frames.push(...translator.push(sse("session.idle", { session_id: "s1" }, 4)))
  const joined = frames.join("")
  assert.match(joined, /"reasoning_content":"想一想"/)
  assert.match(joined, /"content":"答案"/)
  assert.doesNotMatch(joined, /"content":"想一想"/)
})

test("model_request 组件不往外发；tool_call 只看 content 参数", () => {
  const translator = new MuseTranslator("m")
  const frames = []
  frames.push(...translator.push(sse("component.start", { component_type: "model_request", id: "m1" }, 1)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "model_request", id: "m1", payload: { delta: "内部活动" },
  }, 2)))
  // 没有 component.start 的孤儿 tool_call 内容不会展示
  frames.push(...translator.push(sse("component.content", {
    component_type: "tool_call", id: "tc1", payload: { delta: "bash" },
  }, 3)))
  frames.push(...translator.push(sse("session.idle", { session_id: "s1" }, 4)))
  const joined = frames.join("")
  assert.doesNotMatch(joined, /内部活动/)
  assert.doesNotMatch(joined, /bash/)
})

test("error 事件 → 带 status 的 ApiError", () => {
  const translator = new MuseTranslator("m")
  assert.throws(
    () => translator.push(sse("error", { code: "BAD_REQUEST", message: "Invalid request" }, 1)),
    (error) => {
      assert.equal(error.status, 400)
      assert.match(error.message, /BAD_REQUEST/)
      assert.match(error.message, /Invalid request/)
      return true
    },
  )
})

test("error 事件的 401 会标 sessionExpired", () => {
  const translator = new MuseTranslator("m")
  assert.throws(
    () => translator.push(sse("error", { code: "USER_INVALID_TOKEN", message: "expired" }, 1)),
    (error) => {
      assert.equal(error.status, 401)
      assert.equal(error.sessionExpired, true)
      return true
    },
  )
})

test("component.end 没有增量时用完整 content 兜底", () => {
  const translator = new MuseTranslator("m")
  const frames = []
  frames.push(...translator.push(sse("component.start", { component_type: "reply", id: "r1" }, 1)))
  frames.push(...translator.push(sse("component.end", {
    component_type: "reply", id: "r1", payload: { content: "完整回答" },
  }, 2)))
  frames.push(...translator.push(sse("session.idle", { session_id: "s1" }, 3)))
  assert.match(frames.join(""), /"content":"完整回答"/)
})

test("非流式直接累积正文与思考", () => {
  const translator = new MuseTranslator("deepseek-v4-1-flash", { collect: true })
  const frames = []
  frames.push(...translator.push(sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: "你" },
  }, 1)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "reasoning", id: "t1", payload: { delta: "思考" },
  }, 2)))
  frames.push(...translator.push(sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: "好" },
  }, 3)))
  frames.push(...translator.push(sse("session.idle", { session_id: "s1" }, 4)))
  const folded = translator.toCompletion()
  assert.equal(folded.object, "chat.completion")
  assert.equal(folded.model, "deepseek-v4-1-flash")
  assert.equal(folded.choices[0].message.content, "你好")
  assert.equal(folded.choices[0].message.reasoning_content, "思考")
  assert.equal(folded.choices[0].finish_reason, "stop")
})

test("无 id 的 component.end 不重复已经发出的 reply 增量", () => {
  for (const collect of [false, true]) {
    const translator = new MuseTranslator("m", { collect })
    translator.push(sse("component.content", {
      component_type: "reply", id: "r1", payload: { content_delta: "你好" },
    }))
    translator.push(sse("component.end", {
      component_type: "reply", payload: { content: "你好" },
    }))
    translator.push(sse("session.idle", {}))
    if (collect) assert.equal(translator.toCompletion().choices[0].message.content, "你好")
    else assert.equal(translator.finish().join("").match(/你好/gu)?.length || 0, 0)
  }
})

test("session.idle 前 EOF 是断流，不是成功的 stop/[DONE]", () => {
  const translator = new MuseTranslator("m")
  translator.push(sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: "半截回答" },
  }))
  assert.throws(() => translator.finish(), /session\.idle 前中断/)
  assert.equal(translator.done, true)

  const empty = new MuseTranslator("m")
  assert.throws(() => empty.finish(), /session\.idle 前中断/)
})

test("EOF 会冲刷没有末尾空行的错误事件", () => {
  const translator = new MuseTranslator("m")
  translator.push(`event:error\ndata:${JSON.stringify({ code: "BAD_REQUEST", message: "bad" })}`)
  assert.throws(() => translator.finish(), /BAD_REQUEST/)
})

test("分片到达也能正确解析（半行缓冲）", () => {
  const translator = new MuseTranslator("m")
  const full = sse("component.content", {
    component_type: "reply", id: "r1", payload: { content_delta: "hello" },
  }, 1) + sse("session.idle", { session_id: "s1" }, 2)
  const out = []
  const cut = 17
  out.push(...translator.push(full.slice(0, cut)))
  out.push(...translator.push(full.slice(cut)))
  assert.match(out.join(""), /"content":"hello"/)
  assert.equal(translator.done, true)
})
