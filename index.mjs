import { createHash } from "node:crypto"

import { raceAbort } from "./src/async.mjs"
import { remember } from "./src/cache.mjs"
import {
  API_BASE,
  BASE,
  DEFAULT_MAX_CONCURRENCY,
  ICON,
  LOGIN_LABELS,
  PROVIDER,
  PROVIDER_NAME,
  SDK,
} from "./src/constants.mjs"
import {
  fetchSelf,
  readLocalAccounts,
  refreshAccess,
  successPayload,
  userIdOf,
} from "./src/auth.mjs"
import { chromiumLogin, findBrowser } from "./src/browser.mjs"
import {
  clearAgentCache,
  fetchCatalog,
  fetchSubscription,
  modelKeyOf,
  modelsResponse,
  resolveAgentChannel,
  staticModelNeedsPaidPlan,
  staticModels,
} from "./src/catalog.mjs"
import { buildContent, museChat, reasoningEffortOf } from "./src/chat.mjs"
import { loadDevice } from "./src/device.mjs"
import { createLimiter } from "./src/semaphore.mjs"
import {
  CODES,
  chatErrorStatus,
  errorCode,
  errorResponse,
  isAuthFailure,
  signInHeaders,
  upstreamError,
} from "./src/errors.mjs"
import {
  claimDailyReward,
  clearUsageCache,
  computeUsage,
  fetchDailyRewardStatus,
} from "./src/usage.mjs"

const CATALOG_TTL = 10 * 60_000
const CATALOG_FAIL_TTL = 60_000
const PLAN_TTL = 5 * 60_000
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024
const DEFAULT_TTL_MS = 365 * 24 * 3600_000
const cacheCleaners = new Set()

const CACHE_DISPOSE = Symbol("musework.cacheDispose")

function tokenFingerprint(token) {
  return createHash("sha256").update(String(token || "")).digest("hex").slice(0, 32)
}

function accountIdentity(auth) {
  return String(auth?.uid || userIdOf(auth?.access) || auth?.accountId || "").trim()
}

function cacheKeyOf(auth) {
  const identity = accountIdentity(auth)
  return identity ? identity.slice(-64) : tokenFingerprint(auth?.access)
}

function catalogModelOf(models, id) {
  return Object.hasOwn(models, id) ? models[id] : null
}

function catalogHasUsable(models) {
  return Object.values(models).some((model) => model.available !== false)
}

function localCredentialSignature(cred) {
  return tokenFingerprint(cred?.refresh || cred?.access)
}

function bodyTooLargeError() {
  return Object.assign(new RangeError("请求体超过上限"), { bodyTooLarge: true })
}

async function readBodyText(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_REQUEST_BODY_BYTES) throw bodyTooLargeError()
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    try { await reader.cancel() } catch {}
  }
}

async function readJsonBody(input, init) {
  if (typeof init?.body === "string") {
    if (Buffer.byteLength(init.body, "utf8") > MAX_REQUEST_BODY_BYTES) throw bodyTooLargeError()
    return JSON.parse(init.body)
  }
  if (init?.body instanceof Uint8Array) {
    if (init.body.byteLength > MAX_REQUEST_BODY_BYTES) throw bodyTooLargeError()
    return JSON.parse(new TextDecoder().decode(init.body))
  }
  if (init?.body && typeof init.body.getReader === "function") {
    return JSON.parse(await readBodyText(init.body))
  }
  if (input instanceof Request) {
    if (input.body) return JSON.parse(await readBodyText(input.body))
    return JSON.parse(await input.text())
  }
  return {}
}

function createOauthCallback(start, controller) {
  return async (_value, { signal } = {}) => {
    const abortOnSignal = () => controller.abort()
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener("abort", abortOnSignal, { once: true })
    try {
      return await start()
    } catch (error) {
      return { type: "failed", error: String(error?.message ?? error) }
    } finally {
      signal?.removeEventListener("abort", abortOnSignal)
      controller.abort()
    }
  }
}

export const MuseWorkAuthPlugin = async (_ctx = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : fetch
  const findBrowserImpl = typeof options?.findBrowser === "function" ? options.findBrowser : findBrowser
  const device = loadDevice()

  let maxConcurrency = DEFAULT_MAX_CONCURRENCY
  let maxAccounts = 1
  const authExpiries = new Map()
  const authSeen = new Map()
  const catalogCache = new Map()
  const planCache = new Map()
  let catalogGeneration = 0
  const importedLocalAccounts = new Map()
  const localImportsInFlight = new Set()
  const refreshPending = new Map()
  const streamIdleMs = Number.isFinite(options?.streamIdleMs) && options.streamIdleMs > 0
    ? options.streamIdleMs
    : undefined
  const limiters = new Map()
  const limiterSeen = new Map()
  const limiterLimits = new Map()
  const ACCOUNT_IDLE_TTL = 30 * 60_000
  const dropLimiter = (key) => {
    const removed = limiters.delete(key)
    limiterSeen.delete(key)
    return removed
  }
  const recomputeMaxConcurrency = () => {
    const now = Date.now()
    let maxLimit = DEFAULT_MAX_CONCURRENCY
    let count = 0
    for (const [key, limiter] of limiters) {
      const idle = limiter.active === 0 && limiter.pending === 0
      if (idle && now - (limiterSeen.get(key) || 0) > ACCOUNT_IDLE_TTL) {
        dropLimiter(key)
        continue
      }
      count += 1
      if (limiter.limit > maxLimit) maxLimit = limiter.limit
    }
    maxConcurrency = Math.min(1000, maxLimit)
    maxAccounts = Math.min(1000, Math.max(1, count))
  }
  const limiterOf = (auth) => {
    const key = cacheKeyOf(auth) || "default"
    limiterSeen.set(key, Date.now())
    let limiter = limiters.get(key)
    if (!limiter) {
      limiter = createLimiter(limiterLimits.get(key) ?? DEFAULT_MAX_CONCURRENCY)
      limiters.set(key, limiter)
      if (limiters.size > 64) {
        let victim = ""
        let victimSeen = Infinity
        for (const [oldKey, old] of limiters) {
          if (oldKey === key || old.active > 0 || old.pending > 0) continue
          const seen = limiterSeen.get(oldKey) || 0
          if (seen < victimSeen) {
            victim = oldKey
            victimSeen = seen
          }
        }
        if (victim) dropLimiter(victim)
        recomputeMaxConcurrency()
      }
    }
    return limiter
  }
  const forgetLimiter = (auth) => {
    const key = cacheKeyOf(auth) || "default"
    const limiter = limiters.get(key)
    if (limiter && (limiter.active > 0 || limiter.pending > 0)) return
    dropLimiter(key)
    limiterLimits.delete(key)
    authExpiries.delete(key)
    authSeen.delete(key)
    recomputeMaxConcurrency()
  }
  const clearInstanceCaches = () => {
    catalogGeneration += 1
    catalogCache.clear()
    catalogPending.clear()
    planCache.clear()
    planPending.clear()
    importedLocalAccounts.clear()
    localImportsInFlight.clear()
    refreshPending.clear()
    authExpiries.clear()
    authSeen.clear()
    limiters.clear()
    limiterSeen.clear()
    limiterLimits.clear()
    maxConcurrency = DEFAULT_MAX_CONCURRENCY
    maxAccounts = 1
  }

  const rememberExpiry = (auth, expires) => {
    const expiryAt = Number(expires) || 0
    const key = cacheKeyOf(auth) || "default"
    limiterOf(auth)
    if (expiryAt <= Date.now()) return
    authExpiries.set(key, expiryAt)
    authSeen.set(key, Date.now())
    if (authExpiries.size > 64) {
      let victim = ""
      let victimSeen = Infinity
      for (const oldKey of authExpiries.keys()) {
        if (oldKey === key) continue
        const seen = authSeen.get(oldKey) || 0
        if (seen < victimSeen) {
          victim = oldKey
          victimSeen = seen
        }
      }
      if (victim) {
        authExpiries.delete(victim)
        authSeen.delete(victim)
      }
    }
  }

  const syncTtl = (auth) => {
    if (auth?.expires) rememberExpiry(auth, auth.expires)
    else limiterOf(auth)
  }

  const refreshShared = (refreshToken, signal) => {
    const key = tokenFingerprint(refreshToken)
    let task = refreshPending.get(key)
    if (!task) {
      task = refreshAccess(fetchImpl, refreshToken, device).finally(() => {
        if (refreshPending.get(key) === task) refreshPending.delete(key)
      })
      refreshPending.set(key, task)
    }
    return raceAbort(task, signal)
  }

  async function completeLogin(cred, { signal } = {}) {
    let current = {
      access: String(cred?.access ?? "").trim(),
      refresh: String(cred?.refresh ?? "").trim(),
      expires: Number(cred?.expires) || 0,
      source: cred?.source || "",
    }
    if (!current.access) throw upstreamError("登录凭据为空", 400, { code: CODES.invalidRequest })
    let renewed = false
    const renew = async () => {
      const next = await refreshShared(current.refresh, signal)
      renewed = true
      return { ...next, source: current.source || "refresh" }
    }
    if (current.refresh && current.expires > 0 && current.expires <= Date.now()) {
      current = await renew()
    }
    try {
      const profile = await fetchSelf(fetchImpl, current.access, device, { signal })
      const payload = successPayload(profile, current)
      rememberExpiry(current, payload.expires)
      return payload
    } catch (error) {
      if (!isAuthFailure(error) || !current.refresh || renewed) throw error
      current = await renew()
      const profile = await fetchSelf(fetchImpl, current.access, device, { signal })
      const payload = successPayload(profile, current)
      rememberExpiry(current, payload.expires)
      return payload
    }
  }

  const catalogPending = new Map()
  const planPending = new Map()

  async function loadCatalog(auth, { signal } = {}) {
    const key = cacheKeyOf(auth)
    const hit = catalogCache.get(key)
    if (hit && Date.now() - hit.at < (hit.ttl || CATALOG_TTL)) {
      remember(catalogCache, key, hit)
      return { models: hit.models, live: hit.live !== false }
    }
    const pending = catalogPending.get(key)
    if (pending) return raceAbort(pending, signal)
    const generation = catalogGeneration
    let task
    task = (async () => {
      try {
        const { models } = await fetchCatalog(fetchImpl, { token: auth.access, device, locale: "zh-CN" })
        if (generation === catalogGeneration) {
          remember(catalogCache, key, { at: Date.now(), models, live: true, ttl: CATALOG_TTL })
        }
        return { models, live: true }
      } catch (error) {
        if (isAuthFailure(error)) throw error
        const fallback = hit?.models ?? staticModels()
        const live = hit?.live === true
        if (generation === catalogGeneration) {
          remember(catalogCache, key, { at: Date.now(), models: fallback, live, ttl: CATALOG_FAIL_TTL })
        }
        return { models: fallback, live }
      }
    })().finally(() => {
      if (catalogPending.get(key) === task) catalogPending.delete(key)
    })
    catalogPending.set(key, task)
    return raceAbort(task, signal)
  }

  async function loadPlan(auth, { signal } = {}) {
    const key = cacheKeyOf(auth)
    const hit = planCache.get(key)
    if (hit && Date.now() - hit.at < PLAN_TTL) {
      remember(planCache, key, hit)
      return hit.tier
    }
    const pending = planPending.get(key)
    if (pending) return raceAbort(pending, signal)
    const generation = catalogGeneration
    let task
    task = (async () => {
      try {
        const subscription = await fetchSubscription(fetchImpl, { token: auth.access, device, signal })
        const tier = String(subscription?.planTier || subscription?.plan || "").trim().toLowerCase()
        if (generation === catalogGeneration) {
          remember(planCache, key, { at: Date.now(), tier })
        }
        return tier
      } catch (error) {
        if (isAuthFailure(error)) throw error
        return ""
      }
    })().finally(() => {
      if (planPending.get(key) === task) planPending.delete(key)
    })
    planPending.set(key, task)
    return raceAbort(task, signal)
  }

  async function planUpgradeErrorOf(modelKey, live, auth, { signal } = {}) {
    if (live || !staticModelNeedsPaidPlan(modelKey)) return null
    const tier = await loadPlan(auth, { signal })
    if (tier !== "free") return null
    return errorResponse("MuseWork 当前套餐没有可用模型", 403, CODES.planRequired)
  }

  const instance = {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: API_BASE,
        models: staticModels(),
        searches: false,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      get maxConcurrency() {
        recomputeMaxConcurrency()
        return maxConcurrency
      },
      get maxAccounts() {
        recomputeMaxConcurrency()
        return maxAccounts
      },
      get refreshLead() {
        const now = Date.now()
        let minRemaining = Infinity
        for (const [key, expires] of authExpiries) {
          if (now - (authSeen.get(key) || 0) > ACCOUNT_IDLE_TTL) {
            authExpiries.delete(key)
            authSeen.delete(key)
            continue
          }
          minRemaining = Math.min(minRemaining, Math.max(0, expires - now))
        }
        const remaining = Number.isFinite(minRemaining) ? minRemaining : DEFAULT_TTL_MS
        return Math.min(Math.max(Math.floor(remaining / 2), 60_000), 24 * 3600_000)
      },

      methods: [
        {
          type: "oauth",
          label: LOGIN_LABELS.browser,
          async authorize() {
            const controller = new AbortController()
            const login = Promise.resolve()
              .then(() => {
                const browser = findBrowserImpl()
                if (!browser) {
                  throw new Error(
                    "没有找到 Chromium 内核浏览器（Chrome / Edge / 360极速 / QQ 等）。"
                    + "装一个，或用 MAGPIE_MUSEWORK_BROWSER 指向它的 exe；"
                    + "也可以改用「从本机导入」。",
                  )
                }
                return chromiumLogin({
                  browser,
                  url: `${BASE}/chat`,
                  timeoutMs: 5 * 60_000,
                  signal: controller.signal,
                  fetchImpl,
                  device,
                })
              })
              .then((cred) => completeLogin(cred))
            login.catch(() => {})
            return {
              url: `${BASE}/chat`,
              opened: true,
              method: "auto",
              instructions:
                "已打开一个临时浏览器窗口，请在 museai.im 完成登录（密码 / Google / Apple 都行）。"
                + "若弹出「安全验证」，请等它自动完成或点一下复选框，再点「登录」；"
                + "登录成功后会自动完成，不需要复制任何东西。",
              close: () => controller.abort(),
              callback: createOauthCallback(() => login, controller),
            }
          },
        },

        {
          type: "oauth",
          label: LOGIN_LABELS.local,
          async authorize() {
            const controller = new AbortController()
            let probe = null
            const start = () => {
              probe ??= Promise.resolve().then(async () => {
                controller.signal.throwIfAborted()
                const locals = readLocalAccounts()
                if (!locals.length) {
                  throw new Error(
                    "没有找到本机 MuseWork 登录态。请先打开 MuseWork 客户端登录一次，"
                    + "或改用「浏览器登录」。",
                  )
                }
                let lastError = null
                let skippedInFlight = false
                for (const cred of locals) {
                  controller.signal.throwIfAborted()
                  const key = cacheKeyOf(cred)
                  const signature = localCredentialSignature(cred)
                  if (importedLocalAccounts.get(key) === signature) continue
                  if (localImportsInFlight.has(key)) {
                    skippedInFlight = true
                    continue
                  }
                  localImportsInFlight.add(key)
                  try {
                    const result = await completeLogin(cred, { signal: controller.signal })
                    importedLocalAccounts.set(key, signature)
                    return result
                  } catch (error) {
                    if (controller.signal.aborted) throw error
                    lastError = error
                  } finally {
                    localImportsInFlight.delete(key)
                  }
                }
                if (lastError) throw lastError
                if (skippedInFlight) throw new Error("正在导入本机 MuseWork 账号，请稍后重试")
                throw new Error(`本机 ${locals.length} 个 MuseWork 账号都已导入`)
              })
              return probe
            }
            return {
              url: BASE,
              opened: true,
              method: "auto",
              instructions: "正在读取本机 MuseWork 登录态（有多个账号时会逐个导入）…",
              close: () => controller.abort(),
              callback: createOauthCallback(start, controller),
            }
          },
        },
      ],

      async refresh(auth) {
        const refreshToken = String(auth?.refresh || "").trim()
        if (!refreshToken) return undefined
        try {
          const renewed = await refreshShared(refreshToken)
          rememberExpiry(auth, renewed.expires)
          return {
            access: renewed.access,
            refresh: renewed.refresh || refreshToken,
            expires: renewed.expires,
          }
        } catch (error) {
          if (isAuthFailure(error)) {
            forgetLimiter(auth)
            importedLocalAccounts.delete(cacheKeyOf(auth))
            throw Object.assign(new Error("MuseWork 登录已失效，请重新登录"), { signIn: "expired" })
          }
          console.warn(`[magpie-musework] 续期失败，保留旧登录态等待重试：${error?.message ?? error}`)
          return undefined
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) {
          importedLocalAccounts.clear()
          return {}
        }
        syncTtl(auth)

        return {
          baseURL: API_BASE,
          apiKey: "",
          headers: {},

          async fetch(input, init = {}) {
            const fresh = await getAuth()
            if (!fresh?.access) {
              importedLocalAccounts.clear()
              return errorResponse("MuseWork 未登录：请重新登录", 401, CODES.signInRequired)
            }
            syncTtl(fresh)

            const request = input instanceof Request ? input : null
            const url = typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : (request?.url ?? "")
            const method = String(init?.method ?? request?.method ?? "GET").toUpperCase()
            const path = url.split("?")[0]
            const signal = init?.signal ?? request?.signal
            const modelIdMatch = /\/models\/([^/]+)$/u.exec(path)

            if (method === "GET" && (/\/models$/u.test(path) || modelIdMatch)) {
              try {
                const { models, live } = await loadCatalog(fresh, { signal })
                if (!modelIdMatch) return modelsResponse(models)
                let id
                try { id = decodeURIComponent(modelIdMatch[1]) } catch {
                  return errorResponse("模型 ID 编码无效", 400, CODES.invalidRequest)
                }
                if (live && !catalogHasUsable(models)) {
                  return errorResponse("MuseWork 当前套餐没有可用模型", 403, CODES.planRequired)
                }
                const model = catalogModelOf(models, id)
                if (!model || model.available === false) {
                  return errorResponse(`MuseWork 没有这个模型：${id}`, 404, CODES.modelNotFound)
                }
                return new Response(JSON.stringify({
                  id: model.id,
                  object: "model",
                  created: 0,
                  owned_by: PROVIDER,
                  name: model.name,
                }), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } })
              } catch (error) {
                signal?.throwIfAborted?.()
                if (isAuthFailure(error)) forgetLimiter(fresh)
                return errorResponse(
                  error?.message || String(error),
                  chatErrorStatus(error),
                  errorCode(error),
                  signInHeaders(error),
                )
              }
            }
            if (!/\/chat\/completions$/u.test(path)) {
              return errorResponse(
                `该端点没有实现：${method} ${url}。本插件只提供 /chat/completions 与 /models。`,
                501,
                CODES.notImplemented,
              )
            }

            let body
            try {
              body = await readJsonBody(input, init)
            } catch (error) {
              if (error?.bodyTooLarge) return errorResponse("请求体超过 32 MiB 上限", 413, CODES.invalidRequest)
              return errorResponse("请求体不是合法的 JSON", 400, CODES.invalidRequest)
            }
            if (!body || typeof body !== "object" || Array.isArray(body)) {
              return errorResponse("请求体必须是 JSON 对象", 400, CODES.invalidRequest)
            }
            if (!Array.isArray(body.messages) || body.messages.length === 0) {
              return errorResponse("messages 必须是非空数组", 400, CODES.invalidRequest)
            }

            const stream = body?.stream === true
            const requestedModel = String(body?.model ?? "").trim()
            if (!requestedModel) {
              return errorResponse("请求缺少 model 字段", 400, CODES.invalidRequest)
            }
            const modelKey = modelKeyOf(requestedModel)
            const reasoningEffort = reasoningEffortOf(body)

            let release = null
            try {
              const content = buildContent(body.messages)
              const catalog = await loadCatalog(fresh, { signal })
              if (catalog.live && !catalogHasUsable(catalog.models)) {
                return errorResponse("MuseWork 当前套餐没有可用模型", 403, CODES.planRequired)
              }
              const catalogEntry = catalogModelOf(catalog.models, modelKey)
              if (catalog.live && (!catalogEntry || catalogEntry.available === false)) {
                return errorResponse(`MuseWork 当前账号没有可用模型：${modelKey}`, 404, CODES.modelNotFound)
              }
              const planError = await planUpgradeErrorOf(modelKey, catalog.live, fresh, { signal })
              if (planError) return planError
              const agent = await resolveAgentChannel(fetchImpl, {
                token: fresh.access,
                device,
                signal,
                cacheKey: cacheKeyOf(fresh),
              })
              release = await limiterOf(fresh).acquire(signal)
              return await museChat({
                fetchImpl,
                token: fresh.access,
                device,
                agentId: agent.agentId,
                channelId: agent.channelId,
                modelKey,
                reasoningEffort,
                body,
                content,
                stream,
                signal,
                onDone: release,
                onAuthFailure: () => {
                  forgetLimiter(fresh)
                  importedLocalAccounts.delete(cacheKeyOf(fresh))
                },
                ...(streamIdleMs ? { idleMs: streamIdleMs } : {}),
              })
            } catch (error) {
              release?.()
              signal?.throwIfAborted?.()
              if (isAuthFailure(error)) forgetLimiter(fresh)
              return errorResponse(
                error?.message || String(error),
                chatErrorStatus(error),
                errorCode(error),
                signInHeaders(error),
              )
            }
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) return { error: "未登录", windows: [] }
        try {
          return await computeUsage({
            fetchImpl,
            token: auth.access,
            device,
            accountId: cacheKeyOf(auth),
            onSubscription: (subscription) => {
              const limit = subscription?.maxConcurrentSessions || subscription?.maxConcurrentTasks
              if (limit) {
                const limiter = limiterOf(auth)
                limiter.setLimit(limit)
                remember(limiterLimits, cacheKeyOf(auth) || "default", limiter.limit, 64)
                recomputeMaxConcurrency()
              }
            },
          })
        } catch (error) {
          if (error?.accountDisabled) {
            return { error: "MuseWork 账号已被封禁/禁用", windows: [] }
          }
          if (isAuthFailure(error)) {
            forgetLimiter(auth)
            return { error: "MuseWork 登录已失效，请重新登录", windows: [], signIn: "expired" }
          }
          return { error: String(error?.message ?? error), windows: [] }
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) return { outcome: "failed", message: "未登录" }
        try {
          const status = await fetchDailyRewardStatus(fetchImpl, { token: auth.access, device })
          if (status.claimedToday) {
            return {
              outcome: "done",
              ...(status.continuousDays > 0 ? { streak: status.continuousDays } : {}),
              message: `今天已签到（连续 ${status.continuousDays} 天，本月已领 ${status.monthlyClaimed} 积分）`,
            }
          }
          if (!status.available) {
            return { outcome: "inactive", message: "当前没有可领取的每日奖励（活动未开启、已达上限或今日已签到）" }
          }
          if (!status.claimable) {
            return { outcome: "inactive", message: "当前没有可领取的每日奖励（活动未开启或已结束）" }
          }

          const claimed = await claimDailyReward(fetchImpl, { token: auth.access, device })
          if (claimed.unavailable) {
            return { outcome: "inactive", message: "今日签到已开放，但上游暂未提供领取接口（rewards-center），已跳过" }
          }
          clearUsageCache(cacheKeyOf(auth))
          if (claimed.alreadyClaimed || (claimed.claimedToday && claimed.grantedCredits === 0)) {
            return {
              outcome: "done",
              ...(claimed.continuousDays > 0 ? { streak: claimed.continuousDays } : {}),
              message: "今天已签到",
            }
          }
          if (claimed.grantedCredits > 0) {
            return {
              outcome: "claimed",
              credit: claimed.grantedCredits,
              ...(claimed.continuousDays > 0 ? { streak: claimed.continuousDays } : {}),
              message: `签到成功，+${claimed.grantedCredits} 积分（连续 ${claimed.continuousDays} 天）`,
            }
          }
          return { outcome: "failed", message: "领取请求已发送，但服务端没有返回 granted_credits" }
        } catch (error) {
          if (error?.accountDisabled) {
            return { outcome: "failed", message: "MuseWork 账号已被封禁/禁用" }
          }
          if (isAuthFailure(error)) {
            forgetLimiter(auth)
            return { outcome: "failed", message: "MuseWork 登录已失效，请重新登录" }
          }
          return { outcome: "failed", message: String(error?.message ?? error) }
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_fallback, { auth } = {}) {
        if (!auth?.access) return staticModels()
        syncTtl(auth)
        return (await loadCatalog(auth)).models
      },
    },

  }
  Object.defineProperty(instance, CACHE_DISPOSE, { value: clearInstanceCaches })
  for (const ref of cacheCleaners) if (!ref.deref()) cacheCleaners.delete(ref)
  cacheCleaners.add(new WeakRef(instance))
  return instance
}

export default MuseWorkAuthPlugin

export const _internal = Object.freeze({
  PROVIDER,
  staticModels,
  clearCaches: () => {
    for (const ref of [...cacheCleaners]) {
      const instance = ref.deref()
      if (!instance) {
        cacheCleaners.delete(ref)
        continue
      }
      instance[CACHE_DISPOSE]?.()
    }
    clearAgentCache()
    clearUsageCache()
  },
})
