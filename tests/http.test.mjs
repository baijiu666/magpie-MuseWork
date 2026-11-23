import assert from "node:assert/strict"
import test from "node:test"

import { cookieValue, requestJson } from "../src/http.mjs"

test("cookieValue 解析引号、转义与合并的 Set-Cookie", () => {
  const headers = new Headers()
  headers.getSetCookie = () => ['refresh_token="token%2Dvalue"; Path=/; HttpOnly']
  assert.equal(cookieValue(headers, "refresh_token"), "token-value")
  assert.equal(cookieValue(new Headers({
    "Set-Cookie": "other=1; Path=/, refresh_token=r2; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/",
  }), "refresh_token"), "r2")
  assert.equal(cookieValue(new Headers({ "Set-Cookie": "other=1; Path=/" }), "refresh_token"), "")
})

test("requestJson 超时映射 504 idle，调用方取消映射 AbortError", async () => {
  const waitAbort = (url, init) => new Promise((resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true })
  })
  await assert.rejects(
    requestJson(waitAbort, "https://example.test", { timeoutMs: 20 }),
    (error) => error.status === 504 && error.idle === true,
  )

  const controller = new AbortController()
  const pending = requestJson(waitAbort, "https://example.test", { signal: controller.signal, timeoutMs: 10_000 })
  controller.abort()
  await assert.rejects(pending, (error) => error.name === "AbortError")
})

test("requestJson 按 content-length 拒绝超限响应", async () => {
  const impl = async () => new Response("{}", { headers: { "Content-Length": "100" } })
  await assert.rejects(
    requestJson(impl, "https://example.test", { maxBytes: 10 }),
    (error) => error.status === 502 && error.internal === true,
  )
})
