import assert from "node:assert/strict"
import test from "node:test"

import { businessError, chatErrorStatus, errorCode, httpError, isAuthFailure, signInHeaders, upstreamStatus } from "../src/errors.mjs"

test("upstreamStatus：登录/额度/限流/超时映射", () => {
  assert.equal(upstreamStatus("USER_INVALID_TOKEN"), 401)
  assert.equal(upstreamStatus("INSUFFICIENT_CREDITS"), 402)
  assert.equal(upstreamStatus("CONCURRENT_SESSION_LIMIT_EXCEEDED"), 409)
  assert.equal(upstreamStatus("TOO_MANY_REQUESTS"), 429)
  assert.equal(upstreamStatus("DEADLINE_EXCEEDED"), 504)
  assert.equal(upstreamStatus("INTERNAL_ERROR"), 503)
  assert.equal(upstreamStatus("BAD_REQUEST"), 400)
})

test("upstreamStatus：404 只给模型不存在，通用 NOT_FOUND 不当模型", () => {
  assert.equal(upstreamStatus("MODEL_NOT_FOUND"), 404)
  assert.equal(upstreamStatus("NO_SUCH_MODEL"), 404)
  assert.equal(upstreamStatus("SESSION_NOT_FOUND"), 502)
  assert.equal(upstreamStatus("NOT_FOUND"), 502)
})

test("upstreamStatus：未知 code 按 HTTP status 兜底", () => {
  assert.equal(upstreamStatus("", 400), 400)
  assert.equal(upstreamStatus("", 429), 429)
  assert.equal(upstreamStatus("", 500), 503)
  assert.equal(upstreamStatus("", 418), 502)
})

test("errorCode / chatErrorStatus 的关键分支", () => {
  assert.equal(errorCode({ status: 401 }), "session_expired")
  assert.equal(errorCode({ status: 402 }), "quota_exhausted")
  assert.equal(errorCode({ status: 409 }), "concurrency_conflict")
  assert.equal(errorCode({ internal: true }), "internal_error")
  assert.equal(errorCode({ idle: true }), "upstream_timeout")
  assert.equal(chatErrorStatus({ status: 403 }), 403)
  assert.equal(chatErrorStatus({ status: 404 }), 404)
  assert.equal(chatErrorStatus({ status: 504 }), 504)
  assert.equal(chatErrorStatus({ status: 0 }), 502)
})

test("httpError：端点 404 不是模型不存在", () => {
  const endpoint = httpError(404, { code: "NOT_FOUND", message: "404 page not found" })
  assert.equal(endpoint.status, 502)
  const model = httpError(404, { code: "MODEL_NOT_FOUND", message: "no such model" })
  assert.equal(model.status, 404)
})

test("httpError：保留 422 与有界的纯文本诊断", () => {
  const invalid = httpError(422, { code: "VALIDATION_FAILED", message: "invalid" })
  assert.equal(invalid.status, 422)
  assert.equal(errorCode(invalid), "invalid_request")
  const plain = httpError(502, "upstream unavailable")
  assert.match(plain.message, /upstream unavailable/)
  const openai = httpError(500, { error: { message: "boom" } })
  assert.match(openai.message, /boom/)
  assert.equal(errorCode(openai), "upstream_unavailable")
})

test("鉴权业务码共用一套判定，登录类错误也标 sessionExpired", () => {
  for (const code of ["USER_INVALID_TOKEN", "TOKEN_EXPIRED", "INVALID_CREDENTIALS", "WRONG_PASSWORD"]) {
    assert.equal(upstreamStatus(code), 401)
    assert.equal(businessError(code, "x").sessionExpired, true)
    assert.deepEqual(signInHeaders({ status: 401, upstreamCode: code }), {})
  }
})

test("isAuthFailure 有业务码时以业务码为准", () => {
  assert.equal(isAuthFailure({ status: 401 }), true)
  assert.equal(isAuthFailure({ status: 401, upstreamCode: "FEATURE_DISABLED" }), false)
  assert.equal(isAuthFailure({ status: 400, upstreamCode: "USER_INVALID_TOKEN" }), true)
  assert.equal(isAuthFailure({ status: 403, accountDisabled: true }), false)
})

test("signInHeaders：鉴权问题不标 kept，套餐/权限 403 才标", () => {
  // 有业务码：只看码。
  assert.deepEqual(signInHeaders({ status: 401, upstreamCode: "USER_INVALID_TOKEN", message: "x" }), {})
  assert.deepEqual(signInHeaders({ status: 401, sessionExpired: true, message: "x" }), {})
  assert.deepEqual(signInHeaders({ status: 403, accountDisabled: true, message: "banned" }), {})
  // 没有码：原文像登录问题也不能标 kept（以前 "Please sign in again" 会误标）。
  assert.deepEqual(signInHeaders({ status: 401, message: "Please sign in again" }), {})
  assert.deepEqual(signInHeaders({ status: 401, message: "登录已失效" }), {})
  // 套餐/权限 403、非鉴权 401：保持登录态。
  assert.deepEqual(
    signInHeaders({ status: 403, upstreamCode: "PLAN_REQUIRED", message: "需要升级套餐" }),
    { "X-Magpie-Sign-In": "kept" },
  )
  assert.deepEqual(
    signInHeaders({ status: 401, upstreamCode: "FEATURE_DISABLED", message: "not enabled" }),
    { "X-Magpie-Sign-In": "kept" },
  )
  assert.deepEqual(signInHeaders({ status: 500 }), {})
})
