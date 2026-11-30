import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { MuseWorkAuthPlugin } from "../index.mjs"
import { BASE, LOGIN_LABELS, PATHS } from "../src/constants.mjs"
import { buildContent, createSession, deleteSession, requestChat, timezoneOf } from "../src/chat.mjs"
import { resolveAgentChannel } from "../src/catalog.mjs"
import { loadDevice } from "../src/device.mjs"
import { SSELines } from "../src/sse.mjs"
import { authHeaders } from "../src/http.mjs"

if (!process.env.MAGPIE_CONFIG_DIR?.trim()) {
  const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-fingerprint-"))
  process.env.MAGPIE_CONFIG_DIR = tempConfigDir
  process.on("exit", () => {
    try { fs.rmSync(tempConfigDir, { recursive: true, force: true }) } catch {}
  })
}
const plugin = await MuseWorkAuthPlugin({}, {})
const loginMethod = plugin.auth.methods.find((candidate) => candidate.label === LOGIN_LABELS.local)
if (!loginMethod) throw new Error("没有可用的本机导入登录方式")
const authorizeFlow = await loginMethod.authorize()
const loginResult = await authorizeFlow.callback()
if (loginResult.type !== "success") throw new Error(`登录失败：${loginResult.error || "unknown"}`)
const token = loginResult.access
const device = loadDevice()

const requestedModels = process.argv.slice(2).filter((arg) => !arg.startsWith("-"))
const idOnly = process.argv.includes("--id-only")

const agentChannel = await resolveAgentChannel(fetch, { token, device, cacheKey: loginResult.uid })

async function runModelRound(modelKey, prompt, effort = "medium") {
  const session = await createSession(fetch, {
    token, device, agentId: agentChannel.agentId, channelId: agentChannel.channelId, modelKey, reasoningEffort: effort,
  })
  try {
    const response = await requestChat(fetch, {
      token,
      device,
      payload: {
        session_id: session.sessionId,
        channel_id: session.channelId,
        agent_id: session.agentId,
        content: buildContent([{ role: "user", content: prompt }]),
        subscribe_stream: true,
        model_key: modelKey,
        reasoning_effort: effort,
        user_timezone: timezoneOf(),
      },
    })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const lines = new SSELines()
    let reply = ""
    let reasoning = ""
    let timing = null
    let error = null
    const consumeEventFrames = (events) => {
      for (const { event, data } of events) {
        if (!data) continue
        let frame
        try { frame = JSON.parse(data) } catch { continue }
        if (event === "component.content" && frame.component_type === "reply") reply += frame.payload?.content_delta || ""
        if (event === "component.content" && frame.component_type === "reasoning") reasoning += frame.payload?.delta || ""
        if (event === "component.end" && frame.component_type === "model_request") timing = frame.payload?.model_timing || null
        if (event === "error") error = frame
      }
    }
    while (!error) {
      const { done, value } = await reader.read()
      consumeEventFrames(lines.push(decoder.decode(value, { stream: !done })))
      if (done) { consumeEventFrames(lines.finish()); break }
    }
    return { reply, reasoning, timing, error }
  } finally {
    await deleteSession(fetch, { token, device, sessionId: session.sessionId })
  }
}

const IDENTITY_PROMPT = "你是什么模型？请只回答：模型名称 + 版本 + 开发商。不要客套。"
const CUTOFF_PROMPT = "你的训练数据截止到哪一天？只回答日期。"
const PROBES = [
  ["strawberry-r", "strawberry 这个单词里有几个字母 r？只回答数字。"],
  ["9.11-vs-9.9", "9.11 和 9.9 哪个大？只回答一个。"],
  ["count-50", "请从 1 数到 30，用逗号分隔，不要省略。"],
  ["zh-idiom", "用一个四字成语形容「雨后春笋」，只回答成语。"],
]

console.log("=".repeat(70))
console.log("模型目录（/api/v1/sessions/models）")
const catalog = await plugin.provider.models({}, { auth: loginResult })
const targetModels = requestedModels.length ? requestedModels : Object.keys(catalog)
for (const [modelId, entry] of Object.entries(catalog)) {
  console.log(`  ${modelId.padEnd(22)} ${String(entry.name).padEnd(24)} rate=${entry.rate ?? "-"} efforts=${Object.keys(entry.variants || {}).join("/") || "-"}`)
}

console.log("\n" + "=".repeat(70))
console.log("① 真实上游模型 id（model_timing.model）")
const upstreamModelIds = new Map()
for (const model of targetModels) {
  const result = await runModelRound(model, "只回答一个字：好")
  if (result.error) {
    console.log(`  ${model.padEnd(22)} ERROR ${result.error.code || ""} ${result.error.message || ""}`)
    continue
  }
  const upstreamModelId = result.timing?.model || "(未返回)"
  upstreamModelIds.set(model, upstreamModelId)
  console.log(`  ${model.padEnd(22)} → ${upstreamModelId}   (status=${result.timing?.status || "?"}, first_token=${result.timing?.first_token_ms ?? "?"}ms)`)
}

if (idOnly) {
  console.log("\n(--id-only：跳过身份/行为探针)")
  process.exit(0)
}

console.log("\n" + "=".repeat(70))
console.log("② 身份问答（每个模型）")
for (const model of targetModels) {
  const result = await runModelRound(model, IDENTITY_PROMPT)
  if (result.error) { console.log(`  [${model}] ERROR ${result.error.code}: ${result.error.message}`); continue }
  console.log(`  [${model}] → ${result.reply.trim().replace(/\s+/g, " ").slice(0, 200)}`)
}

console.log("\n" + "=".repeat(70))
console.log("③ 知识截止 + 行为探针（重点看 gpt-6-astra）")
for (const model of targetModels) {
  const cutoff = await runModelRound(model, CUTOFF_PROMPT)
  console.log(`\n  ── ${model} (${upstreamModelIds.get(model) || "?"}) ──`)
  console.log(`  截止: ${cutoff.error ? `ERROR ${cutoff.error.code}` : cutoff.reply.trim().replace(/\s+/g, " ").slice(0, 160)}`)
  for (const [name, prompt] of PROBES) {
    const probe = await runModelRound(model, prompt)
    const probeSummary = probe.error ? `ERROR ${probe.error.code}` : probe.reply.trim().replace(/\s+/g, " ").slice(0, 120)
    console.log(`  ${name.padEnd(14)} ${probeSummary}`)
  }
}

console.log("\n" + "=".repeat(70))
console.log("④ 积分账本里的资源摘要（最近 5 条）")
const ledgerResponse = await fetch(new URL(`${PATHS.ledger}?page=1&page_size=5`, BASE), {
  headers: authHeaders(loginResult.access, device),
})
if (!ledgerResponse.ok) throw new Error(`积分账本 HTTP ${ledgerResponse.status}`)
const ledger = await ledgerResponse.json()
for (const item of ledger?.data?.items || []) {
  console.log(`  ${String(item.resource_summary || "").padEnd(48)} ${item.title || ""}`)
  for (const detail of item.resource_details || []) console.log(`      → ${detail.type}: ${detail.model} ×${detail.count}`)
}
