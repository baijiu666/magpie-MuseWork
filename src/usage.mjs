// 额度卡片 + 每日奖励（签到）。
//
// 余额是数组（daily / bonus 两个池）：
//   [{credit_type:"daily", total_credits:100, remaining_credits:91},
//    {credit_type:"bonus", total_credits:200, remaining_credits:200}]
//
// 卡片只画一条「积分」：已用 = Σ(total-remaining)，总量 = Σtotal。
// daily 池每天 00:00（北京时间）重置，所以带上 resetsAt。
//
// 每日奖励（网页版「每日奖励」面板，2026-11-15 真机实测）：
//   GET  /api/v1/daily-rewards/status → {claimed_today,claimable,continuous_days,
//        today_reward,monthly_claimed,next_claim_at,reward_steps}
//   POST /api/v1/daily-rewards/claim  → 同样的字段 + {already_claimed,granted_credits}
// 领取后 today_reward 变成「下一次」的奖励（D1 50 → D2 100）。

import { remember } from "./cache.mjs"
import { BASE, PATHS } from "./constants.mjs"
import { httpError, upstreamError } from "./errors.mjs"
import { authHeaders, jsonHeaders, requestJson, unwrap } from "./http.mjs"
import { fetchBalance, fetchSubscription } from "./catalog.mjs"

const USAGE_TTL = 60_000
const cache = new Map()
const pending = new Map()
const generations = new Map()
function number(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function format(value) {
  const n = Math.round(number(value) * 100) / 100
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 })
}

/** 下一个北京时间 00:00（ISO 字符串；magpie 只认 ISO / 数字）。 */
function nextBeijingMidnight(now = Date.now()) {
  const beijing = new Date(now + 8 * 3600_000)
  const next = Date.UTC(
    beijing.getUTCFullYear(),
    beijing.getUTCMonth(),
    beijing.getUTCDate() + 1,
    0, 0, 0, 0,
  ) - 8 * 3600_000
  return new Date(next).toISOString()
}

export async function computeUsage({ fetchImpl, token, device, signal, accountId = "", onSubscription } = {}) {
  const key = String(accountId || token || "").slice(-64)
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < USAGE_TTL) {
    remember(cache, key, hit)
    // 命中缓存也要把套餐并发上限交给调用方，否则新插件实例 60s 内闸门还是默认 1。
    if (hit.subscription && typeof onSubscription === "function") onSubscription(hit.subscription)
    return hit.value
  }
  const generation = generations.get(key) || 0
  // 续期前后的 token 不能共用一次请求：旧 token 的 401 不能误伤新登录态。
  const inflight = pending.get(key)
  if (inflight?.token === token && inflight.generation === generation) {
    const value = await inflight.task
    if ((generations.get(key) || 0) === inflight.generation
        && inflight.subscription && typeof onSubscription === "function") {
      onSubscription(inflight.subscription)
    }
    return value
  }

  const task = (async () => {
    const [balance, subscription] = await Promise.all([
      fetchBalance(fetchImpl, { token, device, signal }),
      fetchSubscription(fetchImpl, { token, device, signal }).catch(() => null),
    ])

    const total = balance.reduce((sum, item) => sum + number(item.total_credits), 0)
    const remaining = balance.reduce((sum, item) => sum + number(item.remaining_credits), 0)
    const used = Math.max(0, total - remaining)
    const hasDaily = balance.some((item) => String(item.credit_type) === "daily")

    const windows = []
    if (total > 0) {
      windows.push({
        name: "积分",
        // used 是路由排序输入：必须给有限数字；超额时允许 >100。
        used: (used / total) * 100,
        amount: used,
        limit: total,
        unit: "积分",
        display: `${format(remaining)} / ${format(total)} 积分`,
        ...(hasDaily ? { resetsAt: nextBeijingMidnight() } : {}),
      })
    } else {
      // 上限拿不到（没有 total）：只展示剩余，标 aside 不参与路由。
      windows.push({
        name: "积分",
        used: 0,
        aside: true,
        unit: "积分",
        display: `${format(remaining)} 积分`,
      })
    }

    const value = {
      ...(accountId ? { user: String(accountId) } : {}),
      ...(subscription?.plan ? { plan: subscription.plan } : {}),
      windows,
    }
    return { value, subscription }
  })()
  const record = { token, task, subscription: null, generation }
  pending.set(key, record)
  try {
    const { value, subscription } = await task
    record.subscription = subscription
    // 签到/主动清理之后完成的旧请求，不能把过期余额或旧套餐重新写回。
    if ((generations.get(key) || 0) === generation && pending.get(key) === record) {
      if (subscription && typeof onSubscription === "function") onSubscription(subscription)
      remember(cache, key, { at: Date.now(), value, subscription })
    }
    return value
  } finally {
    if (pending.get(key) === record) pending.delete(key)
    if (!pending.has(key) && !cache.has(key)) generations.delete(key)
  }
}

export function clearUsageCache(accountKey = "") {
  const key = String(accountKey).slice(-64)
  if (key) {
    cache.delete(key)
    if (pending.has(key)) generations.set(key, (generations.get(key) || 0) + 1)
    else generations.delete(key)
    return
  }
  cache.clear()
  for (const pendingKey of pending.keys()) {
    generations.set(pendingKey, (generations.get(pendingKey) || 0) + 1)
  }
}

/** status / claim 共用的每日奖励字段。 */
function rewardOf(data) {
  return {
    claimedToday: data.claimed_today === true,
    claimable: data.claimable !== false,
    continuousDays: number(data.continuous_days),
    monthlyClaimed: number(data.monthly_claimed),
    alreadyClaimed: data.already_claimed === true,
    grantedCredits: number(data.granted_credits),
  }
}

/** 每日奖励状态：GET /api/v1/daily-rewards/status */
export async function fetchDailyRewardStatus(fetchImpl, { token, device, signal } = {}) {
  const { response, body } = await requestJson(fetchImpl, `${BASE}${PATHS.dailyStatus}`, {
    method: "GET",
    headers: authHeaders(token, device),
    signal,
    timeoutMs: 20_000,
    maxBytes: 1024 * 1024,
  })
  if (!response.ok) throw httpError(response.status, body)
  const data = unwrap(body)
  if (!data || typeof data !== "object") {
    throw upstreamError("MuseWork 每日奖励响应为空", 502, { internal: true })
  }
  return rewardOf(data)
}

/** 领取每日奖励：POST /api/v1/daily-rewards/claim */
export async function claimDailyReward(fetchImpl, { token, device, signal } = {}) {
  const { response, body } = await requestJson(fetchImpl, `${BASE}${PATHS.dailyClaim}`, {
    method: "POST",
    headers: jsonHeaders(token, device),
    body: "{}",
    signal,
    timeoutMs: 30_000,
    maxBytes: 1024 * 1024,
  })
  if (!response.ok) throw httpError(response.status, body)
  const data = unwrap(body)
  if (!data || typeof data !== "object") {
    throw upstreamError("MuseWork 每日奖励领取响应为空", 502, { internal: true })
  }
  return rewardOf(data)
}
