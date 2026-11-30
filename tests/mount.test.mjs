import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

process.env.MAGPIE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musework-mount-"))
process.on("exit", () => {
  try { fs.rmSync(process.env.MAGPIE_CONFIG_DIR, { recursive: true, force: true }) } catch {}
})

const { MuseWorkAuthPlugin, _internal } = await import("../index.mjs")
const { clearAgentCache } = await import("../src/catalog.mjs")
const { LOGIN_LABELS } = await import("../src/constants.mjs")
const { localUserDirName } = await import("../src/device.mjs")
const { clearUsageCache } = await import("../src/usage.mjs")

function jwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.signature`
}

const TOKEN = jwt({ user_id: "10000000001", exp: Math.floor(Date.now() / 1000) + 86400 })

function localHome(t, credentials) {
  const previous = process.env.MAGPIE_MUSEWORK_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "musework-local-"))
  process.env.MAGPIE_MUSEWORK_HOME = home
  t.after(() => {
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    if (previous === undefined) delete process.env.MAGPIE_MUSEWORK_HOME
    else process.env.MAGPIE_MUSEWORK_HOME = previous
  })
  for (const [index, cred] of credentials.entries()) {
    const dir = path.join(home, "users", localUserDirName(cred.uid))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({
      access_token: cred.access,
      refresh_token: cred.refresh || "",
      expires_at: cred.expires || 0,
      credential_session: { version: 1, loggedIn: true },
    }))
    if (index === 0) {
      fs.writeFileSync(path.join(home, "active-account.json"), JSON.stringify({
        accountId: cred.uid,
        localScopeId: cred.uid,
        kind: "personal",
      }))
    }
  }
  return home
}

function localLoginMethod(plugin) {
  return plugin.auth.methods.find((item) => item.label === LOGIN_LABELS.local)
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function sseResponse(frames) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } })
}

function sse(event, data, id = 1) {
  return `id:${id}\nevent:${event}\ndata:${JSON.stringify(data)}\n\n`
}

const CHAT_FRAMES = [
  sse("component.start", { component_type: "reply", id: "r1" }, 1),
  sse("component.content", { component_type: "reply", id: "r1", payload: { content_delta: "Hi" } }, 2),
  sse("component.end", { component_type: "reply", id: "r1", payload: { content: "Hi" } }, 3),
  sse("run.end", { run_id: "run1" }, 4),
  sse("session.idle", { session_id: "s1" }, 5),
]

function fakeFetch({
  chatFrames = CHAT_FRAMES,
  chatStatus = null,
  dailyClaimed = false,
  subscription = { maxConcurrentSessions: 1, maxConcurrentTasks: 1 },
  refreshStatus = null,
} = {}) {
  const calls = []
  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    const method = String(init?.method || "GET").toUpperCase()
    const entry = { url, method, body: init?.body ? String(init.body) : "" }
    calls.push(entry)

    if (url.endsWith("/api/v1/users/self")) {
      return jsonResponse({ data: { id: "10000000001", email: "user@example.com", nickname: "user1" } })
    }
    if (refreshStatus && url.endsWith("/api/v1/auth/tokens/refresh")) {
      return jsonResponse({ code: "USER_INVALID_TOKEN", message: "invalid token" }, refreshStatus)
    }
    if (url.includes("/api/v1/rewards-center/overview")) {
      return jsonResponse({
        data: {
          credits: { total_earned: 1500, current_month_earned: 1500 },
          checkin: {
            available: !dailyClaimed,
            claimed_today: dailyClaimed,
            continuous_days: dailyClaimed ? 1 : 0,
            today_reward_credits: dailyClaimed ? 100 : 50,
            monthly_claimed_credits: dailyClaimed ? 50 : 0,
          },
          server_time: Date.now(),
        },
        result: "ok",
      })
    }
    if (url.endsWith("/api/v1/rewards-center/checkin/claim")) {
      return jsonResponse({
        data: {
          claimed_today: true,
          continuous_days: 1,
          today_reward_credits: 100,
          monthly_claimed_credits: 50,
          already_claimed: false,
          granted_credits: 50,
        },
        result: "ok",
      })
    }
    if (url.includes("/api/v1/sessions/models")) {
      return jsonResponse({
        data: {
          models: [{
            key: "deepseek-v4-1-flash",
            name: "DeepSeek V4.1 Flash",
            description: "fast",
            credit_usage_rate: 0.3,
            supports_images: true,
            reasoning_efforts: ["low", "medium", "high"],
            default_reasoning_effort: "medium",
          }],
          default_basic: "deepseek-v4-1-flash",
        },
      })
    }
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({
        data: {
          agents: [{
            agent_id: "agent-1",
            name: "MuBear",
            agent_status: "active",
            channels: [{ channel_id: "channel-1", channel_type: "web" }],
          }],
        },
      })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "session-1", channel_id: "channel-1", agent_id: "agent-1" } })
    }
    if (url.includes("/api/v1/sessions/session-1/delete")) {
      return jsonResponse({ data: {} })
    }
    if (url.endsWith("/api/v1/chat/completions")) {
      if (chatStatus) return jsonResponse({ code: "BAD_REQUEST", message: "Invalid request" }, chatStatus)
      return sseResponse(chatFrames)
    }
    if (url.endsWith("/api/v1/credits/balance")) {
      return jsonResponse({
        data: [
          { credit_type: "daily", total_credits: 100, remaining_credits: 91 },
          { credit_type: "bonus", total_credits: 200, remaining_credits: 200 },
        ],
      })
    }
    if (url.endsWith("/api/v1/subscription")) {
      return jsonResponse({
        data: {
          tier_label: "Free",
          plan_tier: "free",
          quota: {
            daily_credits: 100,
            max_concurrent_tasks: subscription.maxConcurrentTasks,
            max_concurrent_sessions: subscription.maxConcurrentSessions,
          },
        },
      })
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }
  return { impl, calls }
}

function authObject() {
  return { access: TOKEN, refresh: "refresh-1", expires: Date.now() + 86400_000, uid: "10000000001", accountId: "user@example.com" }
}

test("config 钩子声明 provider 与静态模型表", async () => {
  const plugin = await MuseWorkAuthPlugin({}, {})
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.musework.name, "MuseWork")
  assert.equal(cfg.provider.musework.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider.musework.api, "https://museai.im/api/v1")
  assert.equal(Object.keys(cfg.provider.musework.models).length, 5)
})

test("loader GET /models 返回 OpenAI 列表", async () => {
  const { impl } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/models", { method: "GET" })
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.object, "list")
  assert.equal(json.data[0].id, "deepseek-v4-1-flash")
})

test("loader GET /models/{id} 返回单个模型，未知模型 404", async () => {
  const { impl } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const found = await loader.fetch("https://museai.im/api/v1/models/deepseek-v4-1-flash", { method: "GET" })
  assert.equal(found.status, 200)
  assert.equal((await found.json()).id, "deepseek-v4-1-flash")
  const missing = await loader.fetch("https://museai.im/api/v1/models/nope", { method: "GET" })
  assert.equal(missing.status, 404)
  assert.equal((await missing.json()).error.code, "model_not_found")
})

test("loader POST /chat/completions 流式翻译成 OpenAI chunk", async () => {
  clearAgentCache()
  const { impl, calls } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "musework/deepseek-v4-1-flash",
      stream: true,
      reasoning_effort: "high",
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /text\/event-stream/)
  const text = await response.text()
  assert.match(text, /"content":"Hi"/)
  assert.match(text, /data: \[DONE\]/)

  const sessionCall = calls.find((call) => call.url.endsWith("/api/v1/sessions") && call.method === "POST")
  assert.ok(sessionCall, "应该建了会话")
  const sessionBody = JSON.parse(sessionCall.body)
  assert.equal(sessionBody.model_key, "deepseek-v4-1-flash")
  assert.equal(sessionBody.reasoning_effort, "high")

  const chatCall = calls.find((call) => call.url.endsWith("/api/v1/chat/completions"))
  const chatBody = JSON.parse(chatCall.body)
  assert.equal(chatBody.session_id, "session-1")
  assert.equal(chatBody.channel_id, "channel-1")
  assert.equal(chatBody.agent_id, "agent-1")
  assert.equal(chatBody.subscribe_stream, true)
  assert.equal(chatBody.content[0].text, "hi")
})

test("loader 非流式折叠成 chat.completion", async () => {
  clearAgentCache()
  const { impl } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  const json = await response.json()
  assert.equal(json.object, "chat.completion")
  assert.equal(json.choices[0].message.content, "Hi")
})

test("省略 stream 时按 OpenAI 默认返回非流式 JSON", async () => {
  clearAgentCache()
  const { impl } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.match(response.headers.get("content-type"), /application\/json/)
  const json = await response.json()
  assert.equal(json.object, "chat.completion")
})

test("非流式并发错误也会重试并返回 chat.completion", async () => {
  clearAgentCache()
  let chatCalls = 0
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/sessions/models")) {
      return jsonResponse({ data: { models: [{ key: "deepseek-v4-1-flash", name: "D" }] } })
    }
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{
        agent_id: "a", agent_status: "active", channels: [{ channel_id: "c", channel_type: "web" }],
      }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: `s-${chatCalls}`, channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      chatCalls += 1
      if (chatCalls === 1) {
        return sseResponse([sse("error", { code: "CONCURRENT_SESSION_LIMIT_EXCEEDED", message: "busy" })])
      }
      return sseResponse(CHAT_FRAMES)
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  const json = await response.json()
  assert.equal(chatCalls, 2)
  assert.equal(json.choices[0].message.content, "Hi")
})

test("上游 HTTP 400 → 插件返回 400 + invalid_request", async () => {
  clearAgentCache()
  const { impl } = fakeFetch({ chatStatus: 400 })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 400)
  const json = await response.json()
  assert.equal(json.error.code, "invalid_request")
  assert.match(json.error.message, /Invalid request/)
})

test("非法 JSON 形状在上游调用前返回 invalid_request", async () => {
  const { impl, calls } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  for (const body of ["{", "null", "[]", '"text"', JSON.stringify({ model: "m", messages: {} })]) {
    const response = await loader.fetch("https://museai.im/api/v1/chat/completions", { method: "POST", body })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, "invalid_request")
  }
  assert.equal(calls.length, 0)
})

test("非法图片在上游调用前返回 400，不占并发", async () => {
  const { impl, calls } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4-1-flash",
      stream: true,
      messages: [{
        role: "user",
        content: [{ type: "image_url", image_url: { url: `https://example.com/${"a".repeat(9000)}` } }],
      }],
    }),
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, "invalid_request")
  assert.equal(calls.length, 0)
  assert.equal(plugin.auth.maxConcurrency, 1)
})

test("Uint8Array / ReadableStream / Request 的非法 JSON 都返回 400", async () => {
  const { impl, calls } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const url = "https://museai.im/api/v1/chat/completions"
  const encoder = new TextEncoder()
  const bodies = [
    encoder.encode("{"),
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("{"))
        controller.close()
      },
    }),
    new Request(url, { method: "POST", body: "{" }),
  ]
  for (const body of bodies) {
    const response = await loader.fetch(body instanceof Request ? body : url, {
      method: "POST",
      ...(body instanceof Request ? {} : { body }),
    })
    assert.equal(response.status, 400)
  }
  assert.equal(calls.length, 0)
})

test("不支持的端点 → 501 not_implemented", async () => {
  const { impl } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/embeddings", { method: "POST", body: "{}" })
  assert.equal(response.status, 501)
  const json = await response.json()
  assert.equal(json.error.code, "not_implemented")
})

test("provider.models 用实时目录", async () => {
  clearAgentCache()
  const { impl } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const models = await plugin.provider.models({}, { auth: authObject() })
  assert.deepEqual(Object.keys(models), ["deepseek-v4-1-flash"])
  assert.equal(models["deepseek-v4-1-flash"].capabilities.reasoning, true)
})

test("usage 给出积分窗口", async () => {
  const { impl } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const usage = await plugin.auth.usage(async () => authObject())
  assert.equal(usage.plan, "Free")
  assert.equal(usage.windows.length, 1)
  const window = usage.windows[0]
  assert.equal(window.name, "积分")
  assert.equal(window.amount, 9)
  assert.equal(window.limit, 300)
  assert.ok(Number.isFinite(window.used))
  assert.match(window.display, /291 \/ 300 积分/)
})

test("两个账号未拉额度时 maxAccounts=2，maxConcurrency 仍是每账号 1", async () => {
  const plugin = await MuseWorkAuthPlugin({}, {})
  const expires = Date.now() + 3600_000
  const first = { access: TOKEN, uid: "10000000001", expires }
  const second = {
    access: jwt({ user_id: "10000000002", exp: Math.floor(expires / 1000) + 1 }),
    uid: "10000000002",
    expires,
  }
  await plugin.auth.loader(async () => first)
  await plugin.auth.loader(async () => second)
  assert.equal(plugin.auth.maxConcurrency, 1)
  assert.equal(plugin.auth.maxAccounts, 2)
})

test("并发 refresh 同一 refresh_token 只发一次上游请求", async () => {
  let refreshCalls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/auth/tokens/refresh")) {
      refreshCalls += 1
      await gate
      return jsonResponse({ data: { access_token: TOKEN, expires_in: 3600 } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const auth = authObject()
  const first = plugin.auth.refresh(auth)
  const second = plugin.auth.refresh(auth)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(refreshCalls, 1)
  release()
  const results = await Promise.all([first, second])
  assert.equal(results[0].access, results[1].access)
})

test("loader /models 鉴权失败返回结构化 401，而不是抛异常", async () => {
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/sessions/models")) {
      return jsonResponse({ code: "USER_INVALID_TOKEN", message: "expired" }, 401)
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/models", { method: "GET" })
  assert.equal(response.status, 401)
  const json = await response.json()
  assert.equal(json.error.code, "session_expired")
})

test("目录中不存在的模型请求直接 404，不建会话", async () => {
  const { impl, calls } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-astra", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error.code, "model_not_found")
  assert.ok(!calls.some((call) => call.url.includes("/api/v1/agents")))
  assert.ok(!calls.some((call) => call.url.endsWith("/api/v1/chat/completions")))
})

test("原型链属性不能冒充模型", async () => {
  const { impl, calls } = fakeFetch()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const single = await loader.fetch("https://museai.im/api/v1/models/constructor", { method: "GET" })
  assert.equal(single.status, 404)
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "constructor", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error.code, "model_not_found")
  assert.ok(!calls.some((call) => call.url.includes("/api/v1/agents")))
})

test("实时目录完全没有可用模型时返回 plan_required", async () => {
  let agentCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/sessions/models")) {
      return jsonResponse({ data: { models: [{ key: "only-model", name: "Only", available: false }] } })
    }
    if (url.includes("/api/v1/agents")) agentCalls += 1
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "only-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, "plan_required")
  assert.equal(agentCalls, 0)
})

test("目录不可用时 Free 套餐请求静态付费模型返回 plan_required", async () => {
  let agentCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/sessions/models")) {
      return jsonResponse({ code: "INTERNAL_ERROR", message: "down" }, 500)
    }
    if (url.endsWith("/api/v1/subscription")) {
      return jsonResponse({ data: { tier_label: "Free", plan_tier: "free", quota: {} } })
    }
    if (url.includes("/api/v1/agents")) agentCalls += 1
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-astra", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, "plan_required")
  assert.equal(agentCalls, 0)
})

test("模型目录连续失败也不会把静态兜底误标为 live", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  clearAgentCache()
  let sessions = 0
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/sessions/models")) {
      return jsonResponse({ code: "INTERNAL_ERROR", message: "down" }, 500)
    }
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{
        agent_id: "a", agent_status: "active", channels: [{ channel_id: "c", channel_type: "web" }],
      }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      sessions += 1
      return jsonResponse({ data: { session_id: `s-${sessions}`, channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) return sseResponse(CHAT_FRAMES)
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const request = () => loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "vendor-new-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const first = await request()
  await first.text()
  assert.equal(first.status, 200)
  t.mock.timers.tick(61_000)
  const second = await request()
  await second.text()
  assert.equal(second.status, 200)
  assert.equal(sessions, 2)
})

test("模型目录故障使用 60 秒负缓存，超过后重新请求", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  let modelCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/sessions/models")) {
      modelCalls += 1
      return jsonResponse({ code: "INTERNAL_ERROR", message: "down" }, 500)
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const first = await plugin.provider.models({}, { auth: authObject() })
  const second = await plugin.provider.models({}, { auth: authObject() })
  assert.equal(modelCalls, 1)
  assert.deepEqual(first, second)
  t.mock.timers.tick(60_001)
  await plugin.provider.models({}, { auth: authObject() })
  assert.equal(modelCalls, 2)
})

test("65 个账号时仍保留当前账号且 maxAccounts 有上限", async () => {
  const plugin = await MuseWorkAuthPlugin({}, {})
  const expires = Date.now() + 3600_000
  for (let i = 1; i <= 65; i += 1) {
    const uid = `1000000${String(i).padStart(4, "0")}`
    await plugin.auth.loader(async () => ({
      access: jwt({ user_id: uid, exp: Math.floor(expires / 1000) + 1 }),
      uid,
      expires,
    }))
  }
  assert.equal(plugin.auth.maxAccounts, 64)
  assert.equal(plugin.auth.maxConcurrency, 1)
})

test("清理緩存时在飞的目录请求不会让新请求加入旧任务", async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let modelCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/sessions/models")) {
      modelCalls += 1
      if (modelCalls === 1) await gate
      return jsonResponse({ data: { models: [{ key: "deepseek-v4-1-flash", name: "D" }] } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const first = plugin.provider.models({}, { auth: authObject() })
  await new Promise((resolve) => setImmediate(resolve))
  _internal.clearCaches()
  const second = plugin.provider.models({}, { auth: authObject() })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(modelCalls, 2)
  release()
  await Promise.all([first, second])
})

test("_internal.clearCaches 会清空活跃实例的目录缓存", async () => {
  let modelCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/sessions/models")) {
      modelCalls += 1
      return jsonResponse({ data: { models: [{ key: "deepseek-v4-1-flash", name: "D" }] } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  await plugin.provider.models({}, { auth: authObject() })
  assert.equal(modelCalls, 1)
  _internal.clearCaches()
  await plugin.provider.models({}, { auth: authObject() })
  assert.equal(modelCalls, 2)
})

test("maxConcurrency 随单账号套餐升降", async () => {
  const quota = { maxConcurrentSessions: 5, maxConcurrentTasks: 5 }
  const { impl } = fakeFetch({ subscription: quota })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const auth = authObject()

  clearUsageCache(auth.uid)
  await plugin.auth.usage(async () => auth)
  assert.equal(plugin.auth.maxConcurrency, 5)

  quota.maxConcurrentSessions = 1
  quota.maxConcurrentTasks = 1
  clearUsageCache(auth.uid)
  await plugin.auth.usage(async () => auth)
  assert.equal(plugin.auth.maxConcurrency, 1)
})

test("maxConcurrency 取每账号最大值，maxAccounts 表示活跃账号数", async () => {
  const quota = { maxConcurrentSessions: 3, maxConcurrentTasks: 3 }
  const { impl } = fakeFetch({ subscription: quota })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const first = authObject()
  const second = {
    ...authObject(),
    access: jwt({ user_id: "10000000002", exp: Math.floor(Date.now() / 1000) + 86400 }),
    uid: "10000000002",
    accountId: "second@example.com",
  }

  clearUsageCache(first.uid)
  clearUsageCache(second.uid)
  await plugin.auth.usage(async () => first)
  assert.equal(plugin.auth.maxConcurrency, 3)
  assert.equal(plugin.auth.maxAccounts, 1)

  quota.maxConcurrentSessions = 5
  quota.maxConcurrentTasks = 5
  clearUsageCache(second.uid)
  await plugin.auth.usage(async () => second)
  assert.equal(plugin.auth.maxConcurrency, 5)
  assert.equal(plugin.auth.maxAccounts, 2)
})

test("uid 缺失时同一 JWT 账号轮换 token 不会多出并发槽", async () => {
  const quota = { maxConcurrentSessions: 5, maxConcurrentTasks: 5 }
  const { impl } = fakeFetch({ subscription: quota })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const first = { access: TOKEN, accountId: "display@example.com" }
  const second = {
    access: jwt({ user_id: "10000000001", exp: Math.floor(Date.now() / 1000) + 86400, iat: 1 }),
    accountId: "display@example.com",
  }

  clearUsageCache("10000000001")
  await plugin.auth.usage(async () => first)
  await plugin.auth.usage(async () => second)
  assert.equal(plugin.auth.maxConcurrency, 5)
})

test("refreshLead 按多账号最短 token 剩余寿命计算", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const now = Date.now()
  const plugin = await MuseWorkAuthPlugin({}, {})
  await plugin.auth.loader(async () => ({
    access: jwt({ user_id: "10000000001", exp: Math.floor(now / 1000) + 86400 }),
    uid: "10000000001",
    expires: now + 24 * 3600_000,
  }))
  await plugin.auth.loader(async () => ({
    access: jwt({ user_id: "10000000002", exp: Math.floor(now / 1000) + 7200 }),
    uid: "10000000002",
    expires: now + 2 * 3600_000,
  }))
  assert.equal(plugin.auth.refreshLead, 3600_000)

  t.mock.timers.tick(31 * 60_000)
  assert.equal(plugin.auth.refreshLead, 24 * 3600_000)
})

test("maxConcurrency 剔除 30 分钟没再出现的账号", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const quota = { maxConcurrentSessions: 5, maxConcurrentTasks: 5 }
  const { impl } = fakeFetch({ subscription: quota })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const auth = authObject()

  clearUsageCache(auth.uid)
  await plugin.auth.usage(async () => auth)
  assert.equal(plugin.auth.maxConcurrency, 5)

  t.mock.timers.tick(31 * 60_000)
  assert.equal(plugin.auth.maxConcurrency, 1)
  assert.equal(plugin.auth.maxAccounts, 1)

  await plugin.auth.loader(async () => auth)
  assert.equal(plugin.auth.maxConcurrency, 5)
  assert.equal(plugin.auth.maxAccounts, 1)
})

test("账号刷新 401 时立刻移除并发闸门", async () => {
  const quota = { maxConcurrentSessions: 5, maxConcurrentTasks: 5 }
  const { impl } = fakeFetch({ subscription: quota, refreshStatus: 401 })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const auth = authObject()

  clearUsageCache(auth.uid)
  await plugin.auth.usage(async () => auth)
  assert.equal(plugin.auth.maxConcurrency, 5)

  await assert.rejects(plugin.auth.refresh(auth), /登录已失效/)
  assert.equal(plugin.auth.maxConcurrency, 1)
})

test("流式 SSE 鉴权错误会释放账号闸门", async () => {
  const quota = { maxConcurrentSessions: 5, maxConcurrentTasks: 5 }
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.endsWith("/api/v1/credits/balance")) {
      return jsonResponse({ data: [{ credit_type: "bonus", total_credits: 100, remaining_credits: 100 }] })
    }
    if (url.endsWith("/api/v1/subscription")) {
      return jsonResponse({ data: { tier_label: "Pro", quota: { max_concurrent_sessions: quota.maxConcurrentSessions } } })
    }
    if (url.includes("/api/v1/sessions/models")) {
      return jsonResponse({ data: { models: [{ key: "deepseek-v4-1-flash", name: "D" }] } })
    }
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{
        agent_id: "a", agent_status: "active", channels: [{ channel_id: "c", channel_type: "web" }],
      }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "s-auth", channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      return sseResponse([sse("error", { code: "USER_INVALID_TOKEN", message: "expired" })])
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const auth = authObject()
  clearUsageCache(auth.uid)
  await plugin.auth.usage(async () => auth)
  assert.equal(plugin.auth.maxConcurrency, 5)
  const loader = await plugin.auth.loader(async () => auth)
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const text = await response.text()
  assert.match(text, /USER_INVALID_TOKEN/)
  assert.equal(plugin.auth.maxConcurrency, 1)
})

test("checkin 可领取时真正领取并返回 claimed", async () => {
  const { impl, calls } = fakeFetch({ dailyClaimed: false })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await plugin.auth.checkin(async () => authObject())
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 50)
  assert.equal(result.streak, 1)
  assert.match(result.message, /签到成功，\+50 积分/)
  assert.ok(calls.some((call) => call.url.endsWith("/api/v1/rewards-center/checkin/claim") && call.method === "POST"))
})

test("checkin 今天已领取时返回 done，不再发领取请求", async () => {
  const { impl, calls } = fakeFetch({ dailyClaimed: true })
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await plugin.auth.checkin(async () => authObject())
  assert.equal(result.outcome, "done")
  assert.equal(result.streak, 1)
  assert.match(result.message, /今天已签到/)
  assert.ok(!calls.some((call) => call.url.endsWith("/api/v1/rewards-center/checkin/claim")))
})

test("checkin 上游 401 → failed + 重新登录提示", async () => {
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/rewards-center/overview")) {
      return jsonResponse({ code: "USER_INVALID_TOKEN", message: "Invalid or expired token" }, 401)
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await plugin.auth.checkin(async () => authObject())
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /登录已失效/)
})

test("checkin 活动不可领取但今天未签 → inactive（不误报「已签到」）", async () => {
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.includes("/api/v1/rewards-center/overview")) {
      return jsonResponse({
        data: {
          checkin: {
            available: false,
            claimed_today: false,
            continuous_days: 0,
            today_reward_credits: 0,
            monthly_claimed_credits: 0,
          },
        },
      })
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await plugin.auth.checkin(async () => authObject())
  assert.equal(result.outcome, "inactive")
  assert.match(result.message, /没有可领取的每日奖励/)
})

test("checkin 可领取但领取路由 404 → inactive，不再当成失败重试", async () => {
  const calls = []
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    calls.push({ url, method: String(init?.method || "GET").toUpperCase() })
    if (url.includes("/api/v1/rewards-center/overview")) {
      return jsonResponse({
        data: { checkin: { available: true, claimed_today: false, today_reward_credits: 50 } },
        result: "ok",
      })
    }
    if (url.endsWith("/api/v1/rewards-center/checkin/claim")) {
      return new Response("404 page not found", { status: 404, headers: { "Content-Type": "text/plain" } })
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await plugin.auth.checkin(async () => authObject())
  assert.equal(result.outcome, "inactive")
  assert.match(result.message, /暂未提供领取接口/)
  assert.ok(calls.some((call) => call.url.endsWith("/api/v1/rewards-center/checkin/claim") && call.method === "POST"))
})

test("登录只保留浏览器登录与从本机导入两个入口", async () => {
  const plugin = await MuseWorkAuthPlugin({}, {})
  assert.equal(plugin.auth.methods.length, 2)
  assert.deepEqual(plugin.auth.methods.map((item) => item.label), [LOGIN_LABELS.browser, LOGIN_LABELS.local])
  assert.ok(plugin.auth.methods.every((item) => item.type === "oauth"))
})

test("过期凭据登录最多续期一次，不吊销刚换发的 token", async (t) => {
  let refreshCalls = 0
  let profileCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/auth/tokens/refresh")) {
      refreshCalls += 1
      return jsonResponse({ data: { access_token: TOKEN, expires_in: 3600 } })
    }
    if (url.endsWith("/api/v1/users/self")) {
      profileCalls += 1
      return jsonResponse({ code: "USER_INVALID_TOKEN", message: "still invalid" }, 401)
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  localHome(t, [{
    uid: "10000000001",
    access: jwt({ user_id: "10000000001", exp: Math.floor(Date.now() / 1000) - 3600 }),
    refresh: "r",
    expires: (Math.floor(Date.now() / 1000) - 3600) * 1000,
  }])
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await (await localLoginMethod(plugin).authorize()).callback()
  assert.equal(result.type, "failed", result.error)
  assert.equal(refreshCalls, 1)
  assert.equal(profileCalls, 1)
  assert.match(result.error, /still invalid/)
})

test("新 token 资料请求 401 时也不再次续期", async (t) => {
  let refreshCalls = 0
  let profileCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/auth/tokens/refresh")) {
      refreshCalls += 1
      return jsonResponse({ data: { access_token: TOKEN, expires_in: 3600 } })
    }
    if (url.endsWith("/api/v1/users/self")) {
      profileCalls += 1
      return jsonResponse({ code: "USER_INVALID_TOKEN", message: "still invalid" }, 401)
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  localHome(t, [{ uid: "10000000001", access: TOKEN, refresh: "r", expires: Date.now() + 3600_000 }])
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await (await localLoginMethod(plugin).authorize()).callback()
  assert.equal(result.type, "failed")
  assert.equal(refreshCalls, 1)
  assert.equal(profileCalls, 2)
})

test("登录成功后 refreshLead 立即采用新 token 寿命", async (t) => {
  const expires = Date.now() + 2 * 3600_000
  localHome(t, [{
    uid: "10000000001",
    access: jwt({ user_id: "10000000001", exp: Math.floor(expires / 1000) }),
    refresh: "refresh-1",
  }])
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/users/self")) {
      return jsonResponse({ data: { id: "10000000001", email: "user@example.com" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await (await localLoginMethod(plugin).authorize()).callback()
  assert.equal(result.type, "success")
  assert.ok(plugin.auth.refreshLead <= 3600_000 && plugin.auth.refreshLead > 3500_000)
})

test("登录前秒级 expires_at 先续期，不先打一次必失败的资料请求", async (t) => {
  let refreshCalls = 0
  let profileCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/auth/tokens/refresh")) {
      refreshCalls += 1
      return jsonResponse({ data: { access_token: TOKEN, expires_in: 3600 } })
    }
    if (url.endsWith("/api/v1/users/self")) {
      profileCalls += 1
      return jsonResponse({ data: { id: "10000000001" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  localHome(t, [{ uid: "10000000001", access: TOKEN, refresh: "r", expires: 1000 }])
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const result = await (await localLoginMethod(plugin).authorize()).callback()
  assert.equal(result.type, "success")
  assert.equal(refreshCalls, 1)
  assert.equal(profileCalls, 1)
})

test("本机客户端导入在没登录时给出可操作错误", async (t) => {
  const previous = process.env.MAGPIE_MUSEWORK_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "musework-empty-"))
  process.env.MAGPIE_MUSEWORK_HOME = home
  t.after(() => {
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    if (previous === undefined) delete process.env.MAGPIE_MUSEWORK_HOME
    else process.env.MAGPIE_MUSEWORK_HOME = previous
  })
  const plugin = await MuseWorkAuthPlugin({}, {})
  const flow = await localLoginMethod(plugin).authorize()
  const result = await flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /没有找到本机 MuseWork 登录态/)
  assert.match(result.error, /浏览器登录/)
})

test("本机有多个账号时逐个导入，导入完给出提示", async (t) => {
  const previous = process.env.MAGPIE_MUSEWORK_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "musework-multi-"))
  process.env.MAGPIE_MUSEWORK_HOME = home
  t.after(() => {
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    if (previous === undefined) delete process.env.MAGPIE_MUSEWORK_HOME
    else process.env.MAGPIE_MUSEWORK_HOME = previous
  })

  const users = ["10000000001", "10000000002"]
  for (const uid of users) {
    const dir = path.join(home, "users", localUserDirName(uid))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({
      access_token: jwt({ user_id: uid, exp: Math.floor(Date.now() / 1000) + 86400 }),
      refresh_token: `refresh-${uid}`,
      credential_session: { version: 1, loggedIn: true },
    }))
  }

  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    if (url.endsWith("/api/v1/users/self")) {
      const auth = new Headers(init?.headers || {}).get("authorization") || ""
      const token = auth.replace(/^Bearer\s+/iu, "")
      const uid = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).user_id
      return jsonResponse({ data: { id: uid, email: `${uid}@example.com`, nickname: uid } })
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }

  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const method = localLoginMethod(plugin)
  const first = await (await method.authorize()).callback()
  const second = await (await method.authorize()).callback()
  const third = await (await method.authorize()).callback()

  assert.equal(first.type, "success")
  assert.equal(second.type, "success")
  assert.notEqual(first.uid, second.uid)
  assert.equal(third.type, "failed")
  assert.match(third.error, /都已导入/)

  await plugin.auth.loader(async () => ({}))
  const fourth = await (await method.authorize()).callback()
  assert.equal(fourth.type, "success")
})

test("并发双击从本机导入只处理同一个账号一次", async (t) => {
  localHome(t, [{
    uid: "10000000001",
    access: TOKEN,
    refresh: "refresh-1",
    expires: Date.now() + 86400_000,
  }])
  let profileCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/users/self")) {
      profileCalls += 1
      await new Promise((resolve) => setImmediate(resolve))
      return jsonResponse({ data: { id: "10000000001", email: "user@example.com" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const method = localLoginMethod(plugin)
  const first = await method.authorize()
  const second = await method.authorize()
  const [a, b] = await Promise.all([first.callback(), second.callback()])
  assert.deepEqual([a.type, b.type].sort(), ["failed", "success"])
  assert.match([a, b].find((result) => result.type === "failed").error, /正在导入/)
  assert.equal(profileCalls, 1)
})

test("取消本机导入不会读取或续期账号", async (t) => {
  localHome(t, [{
    uid: "10000000001",
    access: jwt({ user_id: "10000000001", exp: Math.floor(Date.now() / 1000) - 3600 }),
    refresh: "refresh-old",
    expires: (Math.floor(Date.now() / 1000) - 3600) * 1000,
  }])
  let refreshCalls = 0
  let profileCalls = 0
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/auth/tokens/refresh")) {
      refreshCalls += 1
      return jsonResponse({ data: { access_token: TOKEN, expires_in: 3600 } })
    }
    if (url.endsWith("/api/v1/users/self")) profileCalls += 1
    return jsonResponse({ data: { id: "10000000001" } })
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const flow = await localLoginMethod(plugin).authorize()
  flow.close()
  const result = await flow.callback()
  assert.equal(result.type, "failed")
  assert.equal(refreshCalls, 0)
  assert.equal(profileCalls, 0)
})

test("账号 B 刷新失败不会清掉账号 A 的本机导入游标", async (t) => {
  localHome(t, [
    {
      uid: "10000000001",
      access: jwt({ user_id: "10000000001", exp: Math.floor(Date.now() / 1000) + 86400 }),
      refresh: "refresh-1",
      expires: Date.now() + 86400_000,
    },
    {
      uid: "10000000002",
      access: jwt({ user_id: "10000000002", exp: Math.floor(Date.now() / 1000) + 86400 }),
      refresh: "refresh-2",
      expires: Date.now() + 86400_000,
    },
  ])
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/auth/tokens/refresh")) {
      return jsonResponse({ code: "USER_INVALID_TOKEN", message: "expired" }, 401)
    }
    if (url.endsWith("/api/v1/users/self")) {
      const token = new Headers(init.headers || {}).get("authorization")?.replace(/^Bearer\s+/iu, "") || ""
      const uid = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).user_id
      return jsonResponse({ data: { id: uid, email: `${uid}@example.com` } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const method = localLoginMethod(plugin)
  const first = await (await method.authorize()).callback()
  const second = await (await method.authorize()).callback()
  assert.equal(first.type, "success")
  assert.equal(second.type, "success")
  await assert.rejects(plugin.auth.refresh(second), /登录已失效/)
  const again = await (await method.authorize()).callback()
  assert.equal(again.uid, second.uid)
  assert.notEqual(again.uid, first.uid)
})

test("客户端重新登录后同一账号可以再次从本机导入", async (t) => {
  const home = localHome(t, [{
    uid: "10000000001",
    access: TOKEN,
    refresh: "refresh-1",
    expires: Date.now() + 86400_000,
  }])
  const impl = async (input) => {
    const url = String(input?.url || input)
    if (url.endsWith("/api/v1/users/self")) {
      return jsonResponse({ data: { id: "10000000001", email: "user@example.com" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const method = localLoginMethod(plugin)
  assert.equal((await (await method.authorize()).callback()).type, "success")
  assert.equal((await (await method.authorize()).callback()).type, "failed")

  const newAccess = jwt({ user_id: "10000000001", exp: Math.floor(Date.now() / 1000) + 86400, iat: 1 })
  fs.writeFileSync(path.join(home, "users", localUserDirName("10000000001"), "auth-token.json"), JSON.stringify({
    access_token: newAccess,
    refresh_token: "refresh-2",
    credential_session: { version: 1, loggedIn: true },
  }))
  const renewed = await (await method.authorize()).callback()
  assert.equal(renewed.type, "success")
  assert.equal(renewed.access, newAccess)
})

test("并发会话上限：首个请求回 CONCURRENT_SESSION_LIMIT_EXCEEDED，自动重试成功", async () => {
  clearAgentCache()
  let chatCalls = 0
  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({
        data: {
          agents: [{
            agent_id: "agent-1",
            name: "MuBear",
            agent_status: "active",
            channels: [{ channel_id: "channel-1", channel_type: "web" }],
          }],
        },
      })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: `session-${Date.now()}`, channel_id: "channel-1", agent_id: "agent-1" } })
    }
    if (url.includes("/api/v1/sessions/") && url.endsWith("/delete")) {
      return jsonResponse({ data: {} })
    }
    if (url.endsWith("/api/v1/chat/completions")) {
      chatCalls += 1
      if (chatCalls === 1) {
        return sseResponse([
          sse("error", { code: "CONCURRENT_SESSION_LIMIT_EXCEEDED", message: "Concurrent session limit reached" }, 1),
        ])
      }
      return sseResponse(CHAT_FRAMES)
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }

  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const text = await response.text()
  assert.equal(chatCalls, 2, "应该重试了一次")
  assert.match(text, /"content":"Hi"/)
  assert.doesNotMatch(text, /CONCURRENT_SESSION_LIMIT_EXCEEDED/)
})

test("已经输出内容后遇到并发错误不重试，避免重复正文", async () => {
  clearAgentCache()
  let chatCalls = 0
  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{
        agent_id: "agent-1", agent_status: "active", channels: [{ channel_id: "channel-1", channel_type: "web" }],
      }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: `session-${chatCalls}`, channel_id: "channel-1", agent_id: "agent-1" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      chatCalls += 1
      return sseResponse([
        sse("component.content", { component_type: "reply", id: "r1", payload: { content_delta: "半截" } }, 1),
        sse("error", { code: "CONCURRENT_SESSION_LIMIT_EXCEEDED", message: "concurrent" }, 2),
      ])
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const text = await response.text()
  assert.equal(chatCalls, 1)
  assert.equal((text.match(/半截/gu) || []).length, 1)
  assert.match(text, /CONCURRENT_SESSION_LIMIT_EXCEEDED/)
  assert.doesNotMatch(text, /"content":"Hi"/)
})

test("并发重试最多创建 3 个 turn，不会嵌套成第 4 个", async () => {
  const { museChat } = await import("../src/chat.mjs")
  let sessions = 0
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      sessions += 1
      return jsonResponse({ data: { session_id: `s-${sessions}`, channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      return sseResponse([sse("error", { code: "CONCURRENT_SESSION_LIMIT_EXCEEDED", message: "busy" })])
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const response = await museChat({
    fetchImpl: impl,
    token: TOKEN,
    device: {},
    agentId: "a",
    channelId: "c",
    modelKey: "m",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    retryBaseMs: 1,
    onDone: () => {},
  })
  const text = await response.text()
  assert.equal(sessions, 3)
  assert.match(text, /CONCURRENT_SESSION_LIMIT_EXCEEDED/)
  assert.doesNotMatch(text, /data: \[DONE\]/)
})

test("非流式空闲超时会 abort 上游 signal", async () => {
  const { museChat } = await import("../src/chat.mjs")
  let aborted = false
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "s-idle", channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      return new Response(new ReadableStream({
        start(controller) {
          init.signal?.addEventListener("abort", () => {
            aborted = true
            controller.error(new Error("aborted"))
          }, { once: true })
        },
      }), { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  await assert.rejects(museChat({
    fetchImpl: impl,
    token: TOKEN,
    device: {},
    agentId: "a",
    channelId: "c",
    modelKey: "m",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: false,
    idleMs: 20,
    onDone: () => {},
  }), /没有返回数据/)
  assert.equal(aborted, true)
})

test("上游静默流按空闲超时报错并释放账号", async () => {
  clearAgentCache()
  let deletes = 0
  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{
        agent_id: "agent-idle", agent_status: "active", channels: [{ channel_id: "channel-idle", channel_type: "web" }],
      }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "session-idle", channel_id: "channel-idle", agent_id: "agent-idle" } })
    }
    if (url.includes("/delete")) { deletes += 1; return jsonResponse({ data: {} }) }
    if (url.endsWith("/api/v1/chat/completions")) {
      const encoder = new TextEncoder()
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sse("run.start", { run_id: "idle" }, 1)))
        },
      }), { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl, streamIdleMs: 20 })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const text = await response.text()
  assert.match(text, /没有返回数据/)
  assert.match(text, /"status":504/)
  assert.equal(deletes, 1)
  assert.equal(plugin.auth.maxConcurrency, 1)
})

test("慢客户端产生背压，未读取时不会把上游流全部拉完", async () => {
  const { museChat } = await import("../src/chat.mjs")
  const encoder = new TextEncoder()
  let upstreamPulls = 0
  let chunkNo = 0
  const upstream = new ReadableStream({
    pull(controller) {
      upstreamPulls += 1
      chunkNo += 1
      if (chunkNo <= 20) {
        controller.enqueue(encoder.encode(sse("component.content", {
          component_type: "reply", id: "r1", payload: { content_delta: "x" },
        }, chunkNo)))
      } else {
        controller.enqueue(encoder.encode(sse("session.idle", {}, chunkNo)))
        controller.close()
      }
    },
  })
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "session-backpressure", channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      return new Response(upstream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const response = await museChat({
    fetchImpl: impl,
    token: TOKEN,
    device: {},
    agentId: "a",
    channelId: "c",
    modelKey: "m",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    onDone: () => {},
  })
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const first = await reader.read()
  let text = decoder.decode(first.value, { stream: true })
  const pullsAfterFirstRead = upstreamPulls
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.ok(
    upstreamPulls - pullsAfterFirstRead <= 2,
    `慢客户端期间上游又被读取了 ${upstreamPulls - pullsAfterFirstRead} 次`,
  )
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  assert.match(text, /"content":"x"/)
  assert.match(text, /data: \[DONE\]/)
})

test("慢客户端不触发上游 idle 超时", async () => {
  const { museChat } = await import("../src/chat.mjs")
  const encoder = new TextEncoder()
  let chunkNo = 0
  const upstream = new ReadableStream({
    pull(controller) {
      chunkNo += 1
      if (chunkNo <= 5) {
        controller.enqueue(encoder.encode(sse("component.content", {
          component_type: "reply", id: "r1", payload: { content_delta: "x" },
        }, chunkNo)))
      } else {
        controller.enqueue(encoder.encode(sse("session.idle", {}, chunkNo)))
        controller.close()
      }
    },
  })
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "session-slow", channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      return new Response(upstream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const response = await museChat({
    fetchImpl: impl,
    token: TOKEN,
    device: {},
    agentId: "a",
    channelId: "c",
    modelKey: "m",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    idleMs: 40,
    onDone: () => {},
  })
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const first = await reader.read()
  let text = decoder.decode(first.value, { stream: true })
  await new Promise((resolve) => setTimeout(resolve, 120))
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  assert.doesNotMatch(text, /upstream_timeout|没有返回数据/)
  assert.match(text, /data: \[DONE\]/)
})

test("客户端长时间不读会中止本轮并释放账号槽", async () => {
  const { museChat } = await import("../src/chat.mjs")
  const encoder = new TextEncoder()
  let sessions = 0
  let deletes = 0
  let chunkNo = 0
  const upstream = new ReadableStream({
    pull(controller) {
      chunkNo += 1
      if (chunkNo <= 10) {
        controller.enqueue(encoder.encode(sse("component.content", {
          component_type: "reply", id: "r1", payload: { content_delta: "x" },
        }, chunkNo)))
      } else {
        controller.enqueue(encoder.encode(sse("session.idle", {}, chunkNo)))
        controller.close()
      }
    },
  })
  const impl = async (input, init = {}) => {
    const url = String(input?.url || input)
    const method = String(init?.method || "GET").toUpperCase()
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      sessions += 1
      return jsonResponse({ data: { session_id: "s-stall", channel_id: "c", agent_id: "a" } })
    }
    if (url.includes("/delete")) { deletes += 1; return jsonResponse({ data: {} }) }
    if (url.endsWith("/api/v1/chat/completions")) {
      return new Response(upstream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const response = await museChat({
    fetchImpl: impl,
    token: TOKEN,
    device: {},
    agentId: "a",
    channelId: "c",
    modelKey: "m",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    clientStallMs: 30,
    onDone: () => {},
  })
  const reader = response.body.getReader()
  await reader.read()
  await new Promise((resolve) => setTimeout(resolve, 80))
  const decoder = new TextDecoder()
  let text = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  assert.match(text, /客户端长时间未读取/)
  assert.equal(sessions, 1)
  assert.equal(deletes, 1)
})

test("断流返回结构化错误，不输出正常 [DONE]", async () => {
  for (const stream of [false, true]) {
    clearAgentCache()
    const { impl } = fakeFetch({ chatFrames: [sse("component.content", {
      component_type: "reply", id: "r1", payload: { content_delta: "半截" },
    })] })
    const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
    const loader = await plugin.auth.loader(async () => authObject())
    const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4-1-flash", stream, messages: [{ role: "user", content: "hi" }] }),
    })
    const text = await response.text()
    assert.match(text, /session\.idle 前中断/)
    assert.doesNotMatch(text, /data: \[DONE\]/)
  }
})

test("重试清理期间取消，不再创建会话，删除后才释放账号槽位", async () => {
  clearAgentCache()
  let finishDelete
  let sessions = 0
  let secondSessions = 0
  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{ agent_id: "a", agent_status: "active", channels: [{ channel_id: "c", channel_type: "web" }] }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      sessions += 1
      return jsonResponse({ data: { session_id: "s1", channel_id: "c", agent_id: "a" } })
    }
    if (url.endsWith("/delete")) {
      await new Promise((resolve) => { finishDelete = resolve })
      return jsonResponse({ data: {} })
    }
    if (url.endsWith("/api/v1/chat/completions")) {
      return sseResponse([sse("error", { code: "CONCURRENT_SESSION_LIMIT_EXCEEDED", message: "busy" })])
    }
    return jsonResponse({ code: "NOT_FOUND" }, 404)
  }
  const auth = authObject()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => auth)
  const first = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const second = loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  }).then((response) => { secondSessions = sessions; return response.body.cancel() })
  await first.body.cancel()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(sessions, 1)
  assert.equal(secondSessions, 0)
  finishDelete()
  await second
  assert.equal(sessions, 2)
  assert.equal(secondSessions, 2)
})

test("客户端取消响应流会 abort 上游 fetch（避免中断后继续扣费）", async () => {
  clearAgentCache()
  let aborted = false
  let streamController = null
  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{
        agent_id: "agent-1", name: "MuBear", agent_status: "active",
        channels: [{ channel_id: "channel-1", channel_type: "web" }],
      }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "session-cancel", channel_id: "channel-1", agent_id: "agent-1" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) {
      init.signal?.addEventListener("abort", () => {
        aborted = true
        try { streamController?.close() } catch {}
      }, { once: true })
      const encoder = new TextEncoder()
      return new Response(new ReadableStream({
        start(controller) {
          streamController = controller
          controller.enqueue(encoder.encode(sse("run.start", { run_id: "run-1" }, 1)))
        },
      }), { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }

  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  await response.body.cancel()
  assert.equal(aborted, true, "上游 fetch 的 signal 应该被 abort")
})

test("工具调用写进 reasoning，不伪装成客户端 tool_calls", async () => {
  const toolFrames = [
    sse("component.start", { component_type: "tool_call", id: "tc1", payload: { tool_name: "web_search", tool_call_group_id: "call-1" } }, 1),
    sse("component.content", { component_type: "tool_call", id: "tc1", payload: { content: '{"type":"info"}' } }, 2),
    sse("component.end", { component_type: "tool_call", id: "tc1", payload: { response: "ok" } }, 3),
    sse("component.content", { component_type: "reply", id: "r1", payload: { content_delta: "结论" } }, 4),
    sse("session.idle", { session_id: "s1" }, 5),
  ]
  const impl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "")
    const method = String(init?.method || "GET").toUpperCase()
    if (url.includes("/api/v1/agents")) {
      return jsonResponse({ data: { agents: [{
        agent_id: "agent-1", name: "MuBear", agent_status: "active",
        channels: [{ channel_id: "channel-1", channel_type: "web" }],
      }] } })
    }
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse({ data: { session_id: "session-1", channel_id: "channel-1", agent_id: "agent-1" } })
    }
    if (url.includes("/delete")) return jsonResponse({ data: {} })
    if (url.endsWith("/api/v1/chat/completions")) return sseResponse(toolFrames)
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404)
  }

  clearAgentCache()
  const plugin = await MuseWorkAuthPlugin({}, { fetch: impl })
  const loader = await plugin.auth.loader(async () => authObject())
  const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4-1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const text = await response.text()
  assert.doesNotMatch(text, /"tool_calls":/)
  assert.match(text, /🔧 web_search/)
  assert.match(text, /\{\\"type\\":\\"info\\"\}/)
  assert.match(text, /"content":"结论"/)
})

test("浏览器登录：找不到浏览器时 callback 返回可操作的 failed", async () => {
  const plugin = await MuseWorkAuthPlugin({}, { findBrowser: () => "" })
  const method = plugin.auth.methods.find((item) => item.label.includes("浏览器"))
  assert.ok(method, "应该有浏览器登录方式")
  const flow = await method.authorize()
  assert.equal(flow.opened, true)
  assert.equal(flow.url, "https://museai.im/chat")
  const result = await flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /没有找到 Chromium 内核浏览器/)
})

test("浏览器登录：authorize 不再有 prompts（密码输入已移除）", async () => {
  const plugin = await MuseWorkAuthPlugin({}, { findBrowser: () => "" })
  const method = plugin.auth.methods.find((item) => item.label.includes("浏览器"))
  assert.equal(method.prompts, undefined)
})

test("_internal 暴露诊断件", () => {
  assert.equal(_internal.PROVIDER, "musework")
  assert.equal(typeof _internal.staticModels, "function")
  assert.equal(typeof _internal.clearCaches, "function")
})
