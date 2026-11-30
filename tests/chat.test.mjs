import assert from "node:assert/strict"
import test from "node:test"

import { buildContent, reasoningEffortOf, requestChat, timezoneOf } from "../src/chat.mjs"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

test("单条 user 消息保持原文（不加角色标记）", () => {
  const content = buildContent([{ role: "user", content: "你好" }])
  assert.deepEqual(content.map((block) => block.type), ["text"])
  assert.equal(content[0].text, "你好")
})

test("多轮对话按原文合并，不注入角色标记", () => {
  const content = buildContent([
    { role: "system", content: "你是助手" },
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ])
  assert.equal(content.length, 1)
  assert.equal(content[0].text, "你是助手\n\n第一问\n\n第一答\n\n第二问")
  assert.doesNotMatch(content[0].text, /【/)
})

test("data URL 图片 → image 块（base64 + media_type）", () => {
  const content = buildContent([{
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
    ],
  }])
  assert.equal(content.length, 2)
  assert.equal(content[1].type, "image")
  assert.equal(content[1].image.source.data, PNG)
  assert.equal(content[1].image.source.media_type, "image/png")
})

test("data URL 图片超过单张字节上限时拒绝", () => {
  const data = "A".repeat(11 * 1024 * 1024)
  assert.throws(
    () => buildContent([{
      role: "user",
      content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }],
    }]),
    /单张图片超过 8 MiB/,
  )
})

test("多张图片总计超限时拒绝", () => {
  const url = `data:image/png;base64,${"A".repeat(9 * 1024 * 1024)}`
  const image = { type: "image_url", image_url: { url } }
  assert.throws(
    () => buildContent([{ role: "user", content: [image, image, image] }]),
    /图片总计超过 16 MiB/,
  )
})

test("不支持的图片 URL 明确报错，不静默丢图", () => {
  assert.throws(
    () => buildContent([{
      role: "user",
      content: [{ type: "image_url", image_url: { url: "blob:https://example.com/1" } }],
    }]),
    /图片 URL 不受支持/,
  )
})

test("过长的 http 图片 URL 被拒绝", () => {
  assert.throws(
    () => buildContent([{
      role: "user",
      content: [{ type: "image_url", image_url: `https://example.com/${"a".repeat(9000)}` }],
    }]),
    /图片 URL 超过/,
  )
})

test("http(s) 图片 → image.source.url", () => {
  const content = buildContent([{
    role: "user",
    content: [{ type: "image_url", image_url: "https://example.com/a.png" }],
  }])
  assert.equal(content[0].image.source.url, "https://example.com/a.png")
})

test("助手历史 tool_calls 不再注入文本", () => {
  const content = buildContent([
    { role: "user", content: "查一下" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ function: { name: "web_search", arguments: '{"q":"x"}' } }],
    },
    { role: "tool", content: "结果" },
  ])
  assert.equal(content[0].text, "查一下\n\n结果")
  assert.doesNotMatch(content[0].text, /调用|【/)
})

test("tool 消息只保留原文", () => {
  const content = buildContent([
    { role: "user", content: "查天气" },
    { role: "assistant", content: "" },
    { role: "tool", content: "晴 25℃" },
  ])
  assert.equal(content[0].text, "查天气\n\n晴 25℃")
  assert.doesNotMatch(content[0].text, /【工具结果】/)
})

test("空 messages → 空数组", () => {
  assert.deepEqual(buildContent([]), [])
  assert.deepEqual(buildContent(null), [])
})

test("单条 user 消息（数组形式）也不加角色标记", () => {
  const content = buildContent([{
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
    ],
  }])
  assert.equal(content[0].text, "看图")
  assert.equal(content[1].type, "image")
})

test("reasoningEffortOf 认多种写法", () => {
  assert.equal(reasoningEffortOf({ reasoning_effort: "high" }), "high")
  assert.equal(reasoningEffortOf({ reasoning: { effort: "low" } }), "low")
  assert.equal(reasoningEffortOf({ providerOptions: { musework: { reasoningEffort: "extra-high" } } }), "extra_high")
  assert.equal(reasoningEffortOf({}), "medium")
  assert.equal(reasoningEffortOf({ reasoning_effort: "unknown" }), "medium")
})

test("连接超时映射为 504 upstream_timeout", async () => {
  const waitAbort = (_url, init) => new Promise((resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true })
  })
  await assert.rejects(
    requestChat(waitAbort, { token: "t", payload: {}, connectTimeoutMs: 20 }),
    (error) => error.status === 504 && error.idle === true,
  )
})

test("timezoneOf 返回合法 IANA 名称或空串", () => {
  const tz = timezoneOf()
  assert.equal(typeof tz, "string")
  if (tz) assert.doesNotMatch(tz, /[\r\n]/)
})
