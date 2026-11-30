import { remember } from "./cache.mjs"
import { BASE, PATHS } from "./constants.mjs"
import { httpError, upstreamError } from "./errors.mjs"
import { authHeaders, jsonHeaders, requestJson, requestJsonOrThrow, unwrap } from "./http.mjs"
import { fetchBalance, fetchSubscription } from "./catalog.mjs"

const USAGE_TTL = 60_000
const usageCache = new Map()
const pending = new Map()
const generations = new Map()
function nonNegativeNumber(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function formatCreditAmount(value) {
  const rounded = Math.round(nonNegativeNumber(value) * 100) / 100
  return rounded.toLocaleString("en-US", { maximumFractionDigits: 2 })
}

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
  const hit = usageCache.get(key)
  if (hit && Date.now() - hit.at < USAGE_TTL) {
    remember(usageCache, key, hit)
    if (hit.subscription && typeof onSubscription === "function") onSubscription(hit.subscription)
    return hit.value
  }
  const generation = generations.get(key) || 0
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

    const total = balance.reduce((sum, item) => sum + nonNegativeNumber(item.total_credits), 0)
    const remaining = balance.reduce((sum, item) => sum + nonNegativeNumber(item.remaining_credits), 0)
    const used = Math.max(0, total - remaining)
    const hasDaily = balance.some((item) => String(item.credit_type) === "daily")

    const windows = []
    if (total > 0) {
      windows.push({
        name: "积分",
        used: (used / total) * 100,
        amount: used,
        limit: total,
        unit: "积分",
        display: `${formatCreditAmount(remaining)} / ${formatCreditAmount(total)} 积分`,
        ...(hasDaily ? { resetsAt: nextBeijingMidnight() } : {}),
      })
    } else {
      windows.push({
        name: "积分",
        used: 0,
        aside: true,
        unit: "积分",
        display: `${formatCreditAmount(remaining)} 积分`,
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
    if ((generations.get(key) || 0) === generation && pending.get(key) === record) {
      if (subscription && typeof onSubscription === "function") onSubscription(subscription)
      remember(usageCache, key, { at: Date.now(), value, subscription })
    }
    return value
  } finally {
    if (pending.get(key) === record) pending.delete(key)
    if (!pending.has(key) && !usageCache.has(key)) generations.delete(key)
  }
}

export function clearUsageCache(accountKey = "") {
  const key = String(accountKey).slice(-64)
  if (key) {
    usageCache.delete(key)
    if (pending.has(key)) generations.set(key, (generations.get(key) || 0) + 1)
    else generations.delete(key)
    return
  }
  usageCache.clear()
  for (const pendingKey of pending.keys()) {
    generations.set(pendingKey, (generations.get(pendingKey) || 0) + 1)
  }
}

function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"
  } catch {
    return "Asia/Shanghai"
  }
}

// 上游把每日签到从 /daily-rewards/* 迁到了 /rewards-center/*：
// overview 里用 checkin.available 表示今天是否有可领取的奖励。
// 兼容旧字段，便于上游继续调整响应结构时不必再改插件。
function rewardOf(data) {
  const checkin = data?.checkin && typeof data.checkin === "object" ? data.checkin : (data ?? {})
  const available = checkin.available === true
  const claimedToday = checkin.claimed_today === true || checkin.claimedToday === true
  return {
    available,
    claimedToday,
    claimable: available && !claimedToday,
    continuousDays: nonNegativeNumber(checkin.continuous_days ?? checkin.continuousDays ?? checkin.streak_days ?? checkin.streak),
    monthlyClaimed: nonNegativeNumber(checkin.monthly_claimed_credits ?? checkin.monthly_claimed ?? checkin.monthlyClaimed),
    alreadyClaimed: checkin.already_claimed === true,
    grantedCredits: nonNegativeNumber(checkin.granted_credits ?? checkin.grantedCredits ?? checkin.credits),
    todayReward: nonNegativeNumber(checkin.today_reward_credits ?? checkin.today_reward ?? checkin.todayReward),
  }
}

export async function fetchDailyRewardStatus(fetchImpl, { token, device, signal } = {}) {
  const url = `${BASE}${PATHS.rewardsOverview}?timezone=${encodeURIComponent(browserTimeZone())}`
  const data = await requestJsonOrThrow(fetchImpl, url, {
    method: "GET",
    headers: authHeaders(token, device),
    signal,
    timeoutMs: 20_000,
    maxBytes: 1024 * 1024,
  })
  if (!data || typeof data !== "object") {
    throw upstreamError("MuseWork 每日奖励响应为空", 502, { internal: true })
  }
  return rewardOf(data)
}

export async function claimDailyReward(fetchImpl, { token, device, signal } = {}) {
  const { response, body } = await requestJson(fetchImpl, `${BASE}${PATHS.rewardsClaim}`, {
    method: "POST",
    headers: jsonHeaders(token, device),
    body: "{}",
    signal,
    timeoutMs: 30_000,
    maxBytes: 1024 * 1024,
  })
  // 上游当前未公开领取写接口；404 说明路由不存在，按“暂不可领取”降级，
  // 避免插件每 30 分钟把它当成失败重试。
  if (response.status === 404) {
    return { ...rewardOf({}), unavailable: true }
  }
  if (!response.ok) throw httpError(response.status, body)
  const data = unwrap(body)
  if (!data || typeof data !== "object") {
    throw upstreamError("MuseWork 每日奖励领取响应为空", 502, { internal: true })
  }
  return rewardOf(data)
}
