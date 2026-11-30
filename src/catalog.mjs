import { raceAbort } from "./async.mjs"
import { remember } from "./cache.mjs"
import { API_BASE, BASE, FALLBACK_MODELS, PATHS, PROVIDER, SDK } from "./constants.mjs"
import { upstreamError } from "./errors.mjs"
import { authHeaders, requestJsonOrThrow } from "./http.mjs"

function effortsOf(raw) {
  const list = Array.isArray(raw?.reasoning_efforts) ? raw.reasoning_efforts : []
  const out = []
  for (const item of list) {
    const value = String(item ?? "").trim().toLowerCase()
    if (value && !out.includes(value)) out.push(value)
  }
  return out
}

function variantsOf(efforts) {
  return efforts.length ? Object.fromEntries(efforts.map((level) => [level, {}])) : {}
}

function visionOf(raw) {
  return raw?.supports_images === true
}

export function staticModels() {
  return Object.fromEntries(FALLBACK_MODELS.map((model) => {
    const entry = modelEntry({
      key: model.id,
      name: model.name,
      description: model.description,
      credit_usage_rate: model.rate,
      supports_images: model.vision === true,
      reasoning_efforts: model.efforts,
    })
    return [model.id, entry]
  }))
}

export function staticModelNeedsPaidPlan(modelKey) {
  const model = FALLBACK_MODELS.find((item) => item.id === modelKey)
  return Boolean(model) && model.availableOnFreePlan !== true
}

export function modelEntry(raw) {
  const id = String(raw?.key ?? raw?.id ?? "").trim()
  if (!id) return null
  const efforts = effortsOf(raw)
  const vision = visionOf(raw)
  const rate = Number(raw?.credit_usage_rate)
  const variants = variantsOf(efforts)
  return {
    id,
    providerID: PROVIDER,
    name: String(raw?.name ?? "").trim() || id,
    ...(String(raw?.description ?? "").trim() ? { description: String(raw.description).trim() } : {}),
    ...(Number.isFinite(rate) ? { rate } : {}),
    free: false,
    api: { id, url: API_BASE, npm: SDK },
    status: "active",
    available: raw?.available !== false,
    headers: {},
    options: {},
    limit: {},
    tool_call: false,
    attachment: vision,
    reasoning: efforts.length > 0,
    capabilities: {
      temperature: false,
      reasoning: efforts.length > 0,
      attachment: vision,
      toolcall: false,
      input: { text: true, image: vision, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(Object.keys(variants).length ? { variants } : {}),
  }
}

export function modelMapOf(models) {
  const out = {}
  for (const raw of Array.isArray(models) ? models : []) {
    const entry = modelEntry(raw)
    if (entry) out[entry.id] = entry
  }
  return out
}

function localeOf(value) {
  const text = String(value ?? "").trim()
  if (!text) return ""
  return text.replace(/_/gu, "-").slice(0, 32)
}

export async function fetchCatalog(fetchImpl, { token, device, locale, signal } = {}) {
  const url = new URL(PATHS.models, BASE)
  const lang = localeOf(locale)
  if (lang) url.searchParams.set("locale", lang)
  const data = await requestJsonOrThrow(fetchImpl, url.toString(), {
    method: "GET",
    headers: authHeaders(token, device),
    signal,
    timeoutMs: 20_000,
    maxBytes: 2 * 1024 * 1024,
  })
  const raw = Array.isArray(data?.models) ? data.models : []
  const usable = raw.filter((item) => item?.available !== false)
  const picked = usable.length ? usable : raw
  const models = modelMapOf(picked)
  if (Object.keys(models).length === 0) throw upstreamError("MuseWork 模型目录为空", 502, { internal: true })
  return { models }
}

export function modelsResponse(entries) {
  return new Response(JSON.stringify({
    object: "list",
    data: Object.entries(entries).map(([key, model]) => ({
      id: model.id || key,
      object: "model",
      created: 0,
      owned_by: PROVIDER,
      name: model.name,
    })),
  }), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } })
}

const agentCache = new Map()
const agentPending = new Map()
const AGENT_TTL = 5 * 60_000
let agentGeneration = 0

export async function resolveAgentChannel(fetchImpl, { token, device, signal, cacheKey = "" } = {}) {
  const key = cacheKey || String(token || "").slice(-24)
  const hit = agentCache.get(key)
  if (hit && Date.now() - hit.at < AGENT_TTL) {
    remember(agentCache, key, hit)
    return hit.value
  }
  const pending = agentPending.get(key)
  if (pending) return raceAbort(pending, signal)
  const generation = agentGeneration

  let task
  task = (async () => {
    const url = new URL(PATHS.agents, BASE)
    url.searchParams.set("specialty", "all")
    const data = await requestJsonOrThrow(fetchImpl, url.toString(), {
      method: "GET",
      headers: authHeaders(token, device),
      timeoutMs: 20_000,
      maxBytes: 4 * 1024 * 1024,
    })
    const agents = Array.isArray(data?.agents) ? data.agents : []
    if (!agents.length) {
      throw upstreamError("MuseWork 账号下没有可用的智能体（agent）", 502, { code: "upstream_error" })
    }
    const agent = agents.find((item) => item?.agent_status === "active") || agents[0]
    const channel = (Array.isArray(agent?.channels) ? agent.channels : [])
      .find((item) => item?.channel_type === "web" && item?.channel_id) || agent?.channels?.find((item) => item?.channel_id)
    if (!channel?.channel_id) {
      throw upstreamError("MuseWork 智能体没有可用的频道（channel）", 502, { internal: true })
    }
    const agentId = String(agent.agent_id || "")
    if (!agentId) throw upstreamError("MuseWork 智能体缺少 agent_id", 502, { internal: true })
    const value = { agentId, channelId: String(channel.channel_id) }
    if (generation === agentGeneration) {
      remember(agentCache, key, { at: Date.now(), value })
    }
    return value
  })().finally(() => {
    if (agentPending.get(key) === task) agentPending.delete(key)
  })
  agentPending.set(key, task)
  return raceAbort(task, signal)
}

export function clearAgentCache() {
  agentGeneration += 1
  agentCache.clear()
  agentPending.clear()
}

export async function fetchSubscription(fetchImpl, { token, device, signal } = {}) {
  const data = await requestJsonOrThrow(fetchImpl, `${BASE}${PATHS.subscription}`, {
    method: "GET",
    headers: authHeaders(token, device),
    signal,
    timeoutMs: 20_000,
    maxBytes: 1024 * 1024,
  })
  if (!data || typeof data !== "object") throw upstreamError("MuseWork 套餐响应为空", 502, { internal: true })
  const concurrency = Number(data?.quota?.max_concurrent_tasks)
  const sessions = Number(data?.quota?.max_concurrent_sessions)
  const monthly = Number(data?.quota?.monthly_credits ?? data?.monthly_credits_granted)
  const periodEnd = Number(data?.current_period_end)
  return {
    plan: typeof data.tier_label === "string" ? data.tier_label : "",
    planTier: typeof data.plan_tier === "string" ? data.plan_tier.trim().toLowerCase() : "",
    maxConcurrentTasks: Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 0,
    maxConcurrentSessions: Number.isInteger(sessions) && sessions > 0 ? sessions : 0,
    monthlyCredits: Number.isFinite(monthly) && monthly > 0 ? monthly : 0,
    currentPeriodEnd: Number.isFinite(periodEnd) && periodEnd > 0 ? periodEnd * 1000 : 0,
  }
}

export async function fetchBalance(fetchImpl, { token, device, signal } = {}) {
  const list = await requestJsonOrThrow(fetchImpl, `${BASE}${PATHS.balance}`, {
    method: "GET",
    headers: authHeaders(token, device),
    signal,
    timeoutMs: 20_000,
    maxBytes: 1024 * 1024,
  })
  if (!Array.isArray(list)) throw upstreamError("MuseWork 余额响应不是数组（响应形状变了）", 502, { internal: true })
  return list.filter((item) => item && typeof item === "object")
}

export function modelKeyOf(model) {
  return String(model ?? "").trim().replace(/^[^/]+\//u, "")
}
