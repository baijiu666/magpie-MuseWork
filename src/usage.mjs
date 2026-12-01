import { remember } from "./cache.mjs"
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

function creditWindow(name, total, remaining, { aside = false, resetsAt, zeroAsBar = false } = {}) {
  const base = {
    name,
    unit: "积分",
    ...(aside ? { aside: true } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  }
  if (total > 0 || zeroAsBar) {
    const used = total > 0 ? Math.max(0, total - remaining) : 0
    return {
      ...base,
      used: total > 0 ? (used / total) * 100 : 0,
      amount: used,
      limit: total,
      display: `${formatCreditAmount(remaining)} / ${formatCreditAmount(total)} 积分`,
    }
  }
  return {
    ...base,
    balance: remaining,
    display: `${formatCreditAmount(remaining)} 积分`,
  }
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

    const totals = new Map()
    for (const item of balance) {
      const type = String(item.credit_type ?? "").trim().toLowerCase() || "other"
      const row = totals.get(type) ?? { total: 0, remaining: 0 }
      row.total += nonNegativeNumber(item.total_credits)
      row.remaining += nonNegativeNumber(item.remaining_credits)
      totals.set(type, row)
    }
    const rows = [...totals.values()]
    const totalCredits = rows.reduce((sum, row) => sum + row.total, 0)
    const remaining = rows.reduce((sum, row) => sum + row.remaining, 0)
    const daily = totals.get("daily") ?? { total: 0, remaining: 0 }
    const bonus = totals.get("bonus") ?? { total: 0, remaining: 0 }
    const monthly = totals.get("monthly") ?? { total: 0, remaining: 0 }
    const periodEnd = subscription?.currentPeriodEnd > 0
      ? new Date(subscription.currentPeriodEnd).toISOString()
      : undefined

    const windows = [
      creditWindow("总余额", totalCredits, remaining),
      creditWindow("每日刷新积分", daily.total, daily.remaining, {
        aside: true,
        resetsAt: nextBeijingMidnight(),
      }),
      creditWindow("奖励余额", bonus.total, bonus.remaining, { aside: true }),
      creditWindow("每月积分余额", monthly.total, monthly.remaining, {
        aside: true,
        zeroAsBar: true,
        ...(periodEnd ? { resetsAt: periodEnd } : {}),
      }),
    ]

    const visibleWindows = windows.filter((window) => {
      const limit = Number(window.limit) || 0
      const amount = Number(window.amount) || 0
      const balance = Number(window.balance) || 0
      return limit > 0 || amount > 0 || balance > 0
    })

    const value = {
      ...(accountId ? { user: String(accountId) } : {}),
      ...(subscription?.plan ? { plan: subscription.plan } : {}),
      windows: visibleWindows,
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

