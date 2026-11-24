import assert from "node:assert/strict"
import test from "node:test"

import { clearUsageCache, computeUsage } from "../src/usage.mjs"

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function usageFetch({ balance = 100, balanceStatus = 200, subscriptionStatus = 200, limit = 1, onBalance } = {}) {
  return async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/credits/balance")) {
      await onBalance?.()
      return balanceStatus === 200
        ? json({ data: [{ credit_type: "bonus", total_credits: balance, remaining_credits: balance }] })
        : json({ code: "USER_INVALID_TOKEN", message: "expired" }, balanceStatus)
    }
    if (url.endsWith("/subscription")) {
      return subscriptionStatus === 200
        ? json({ data: { tier_label: "Pro", quota: { max_concurrent_sessions: limit } } })
        : json({ code: "USER_INVALID_TOKEN", message: "expired" }, subscriptionStatus)
    }
    return json({ code: "NOT_FOUND" }, 404)
  }
}

test("旧 token 的 usage 不让刷新后的调用共享失败结果或回写缓存", async (t) => {
  clearUsageCache()
  t.after(() => clearUsageCache())
  let releaseOld
  let freshCalls = 0
  const old = computeUsage({
    fetchImpl: usageFetch({ balanceStatus: 401, onBalance: () => new Promise((resolve) => { releaseOld = resolve }) }),
    token: "old-token", accountId: "account",
  })
  // 让旧请求先注册 pending。
  await new Promise((resolve) => setImmediate(resolve))
  const fresh = computeUsage({
    fetchImpl: usageFetch({ balance: 200, onBalance: () => { freshCalls += 1 } }),
    token: "new-token",
    accountId: "account",
  })
  releaseOld()
  assert.equal((await fresh).windows[0].limit, 200)
  await assert.rejects(old, (error) => error.status === 401)
  assert.equal(freshCalls, 1)
})

test("加入 usage single-flight 的每个调用方都收到套餐回调", async (t) => {
  clearUsageCache()
  t.after(() => clearUsageCache())
  let release
  const fetchImpl = usageFetch({ limit: 5, onBalance: () => new Promise((resolve) => { release = resolve }) })
  const first = computeUsage({ fetchImpl, token: "token", accountId: "account" })
  await new Promise((resolve) => setImmediate(resolve))
  let received = 0
  const second = computeUsage({ fetchImpl, token: "token", accountId: "account", onSubscription: (s) => { received = s.maxConcurrentSessions } })
  release()
  await Promise.all([first, second])
  assert.equal(received, 5)
})

test("清理后完成的旧 usage 不能重新写入缓存，也不删除替代请求", async (t) => {
  clearUsageCache()
  t.after(() => clearUsageCache())
  let releaseOld
  const old = computeUsage({
    fetchImpl: usageFetch({ balance: 100, onBalance: () => new Promise((resolve) => { releaseOld = resolve }) }),
    token: "token", accountId: "account",
  })
  await new Promise((resolve) => setImmediate(resolve))
  clearUsageCache("account")
  let freshCalls = 0
  const fetchFresh = usageFetch({ balance: 200, onBalance: () => { freshCalls += 1 } })
  const fresh = computeUsage({ fetchImpl: fetchFresh, token: "token", accountId: "account" })
  assert.equal((await fresh).windows[0].limit, 200)
  assert.equal(freshCalls, 1)
  releaseOld()
  await old
  const cached = await computeUsage({ fetchImpl: fetchFresh, token: "token", accountId: "account" })
  assert.equal(cached.windows[0].limit, 200)
  assert.equal(freshCalls, 1)
})

test("清理后同 token 的新调用不再加入旧的 pending", async (t) => {
  clearUsageCache()
  t.after(() => clearUsageCache())
  let releaseOld
  const old = computeUsage({
    fetchImpl: usageFetch({ balance: 100, onBalance: () => new Promise((resolve) => { releaseOld = resolve }) }),
    token: "same-token",
    accountId: "account",
  })
  await new Promise((resolve) => setImmediate(resolve))
  clearUsageCache("account")
  let freshCalls = 0
  const fresh = computeUsage({
    fetchImpl: usageFetch({ balance: 200, onBalance: () => { freshCalls += 1 } }),
    token: "same-token",
    accountId: "account",
  })
  assert.equal((await fresh).windows[0].limit, 200)
  assert.equal(freshCalls, 1)
  releaseOld()
  await old
  const cached = await computeUsage({
    fetchImpl: usageFetch({ balance: 999 }),
    token: "same-token",
    accountId: "account",
  })
  assert.equal(cached.windows[0].limit, 200)
})

test("清理后完成的旧套餐不再回写 limiter 回调", async (t) => {
  clearUsageCache()
  t.after(() => clearUsageCache())
  let release
  let applied = 0
  const task = computeUsage({
    fetchImpl: usageFetch({ limit: 5, onBalance: () => new Promise((resolve) => { release = resolve }) }),
    token: "token",
    accountId: "account",
    onSubscription: (subscription) => { applied = subscription.maxConcurrentSessions },
  })
  await new Promise((resolve) => setImmediate(resolve))
  clearUsageCache("account")
  release()
  await task
  assert.equal(applied, 0)
})

test("余额鉴权失败不会被可选的套餐故障吞掉；套餐故障仍可降级", async (t) => {
  clearUsageCache()
  t.after(() => clearUsageCache())
  await assert.rejects(computeUsage({ fetchImpl: usageFetch({ balanceStatus: 401, subscriptionStatus: 500 }), token: "token", accountId: "auth" }), (error) => error.status === 401)
  const value = await computeUsage({ fetchImpl: usageFetch({ subscriptionStatus: 500 }), token: "token", accountId: "degraded" })
  assert.equal(value.windows[0].limit, 100)
})
