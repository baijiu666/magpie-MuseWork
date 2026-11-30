// HTTP 小工具：请求头、JSON 请求、Set-Cookie 解析。
//
// 桌面端的请求头顺序（main.cjs 的 chat stream service）：
//   config.headers（默认空） → X-Device-Type: desktop → X-Device-ID → X-Environment-ID
//   → X-Language → X-Timezone → Accept: text/event-stream
// 缺任何一个都不影响鉴权（2026-11-15 实测），但保持一致可以少踩风控。

import { abortError } from "./async.mjs"
import { ApiError, httpError, upstreamError } from "./errors.mjs"

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

/** 设备头：X-Device-ID 必填时由调用方保证非空。 */
function deviceHeaders(device = {}) {
  const headers = {}
  const id = String(device.id ?? "").trim()
  if (id) headers["X-Device-ID"] = id
  headers["X-Device-Type"] = "desktop"
  return headers
}

/** 鉴权头：Bearer access_token。 */
export function authHeaders(token, device = {}) {
  return {
    ...deviceHeaders(device),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

export function jsonHeaders(token, device = {}) {
  return { ...authHeaders(token, device), "Content-Type": "application/json" }
}

/** 读 Set-Cookie 里的某个 cookie（Node 18+ 的 getSetCookie 兼容写法）。 */
export function cookieValue(headers, name) {
  if (!headers) return ""
  let list = []
  try {
    if (typeof headers.getSetCookie === "function") list = headers.getSetCookie()
    else if (typeof headers.get === "function") {
      const raw = headers.get("set-cookie")
      if (raw) list = [raw]
    }
  } catch {
    list = []
  }
  for (const item of list) {
    // 没有 getSetCookie 时可能拿到合并的 Set-Cookie；按 Cookie 对查找，别漏掉排在后面的值。
    for (const match of String(item || "").matchAll(/(?:^|,)\s*([^=;,\s]+)=([^;]*)/gu)) {
      if (match[1] !== name) continue
      const value = match[2].trim().replace(/^"|"$/gu, "")
      try { return decodeURIComponent(value) } catch { return value }
    }
  }
  return ""
}

function withTimeout(signal, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`请求超过 ${Math.round(timeoutMs / 1000)} 秒`)), timeoutMs)
  timer.unref?.()
  const abort = () => controller.abort(signal?.reason instanceof Error ? signal.reason : new Error("请求已取消"))
  if (signal) {
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", abort)
    },
  }
}

/**
 * 发一个 JSON 请求并尽力解析响应体。
 * 返回 { response, body }；HTTP 非 2xx **不抛**，由调用方决定怎么映射。
 */
export async function requestJson(fetchImpl, url, {
  method = "GET",
  headers = {},
  body,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  const { signal: timed, cleanup } = withTimeout(signal, timeoutMs)
  try {
    const response = await fetchImpl(url, { method, headers, body, signal: timed, redirect: "error" })
    const raw = await readLimitedText(response, maxBytes)
    let json = null
    if (raw) {
      try { json = JSON.parse(raw) } catch { json = null }
    }
    return { response, body: json }
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (signal?.aborted) throw abortError()
    const reason = error?.name === "AbortError" ? "请求超时" : (error?.message || String(error))
    throw upstreamError(`MuseWork 网络请求失败：${reason}`, 504, { idle: true })
  } finally {
    cleanup()
  }
}

/** 发 JSON 请求；HTTP 非 2xx 转成 ApiError，成功时返回解包后的 data。 */
export async function requestJsonOrThrow(fetchImpl, url, options) {
  const { response, body } = await requestJson(fetchImpl, url, options)
  if (!response.ok) throw httpError(response.status, body)
  return unwrap(body)
}

/** 流式读响应体，超过 maxBytes 立即取消；不再先整份读进内存。 */
export async function readLimitedText(response, maxBytes) {
  const limitText = `MuseWork 响应超过 ${Math.round(maxBytes / 1024)} KiB 上限`
  const declared = Number(response.headers?.get?.("content-length"))
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel?.() } catch {}
    throw upstreamError(limitText, 502, { internal: true })
  }
  if (!response.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw upstreamError(limitText, 502, { internal: true })
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    try { await reader.cancel() } catch {}
  }
}

/** 解包 {data,result:"ok"} 或裸对象。 */
export function unwrap(body) {
  if (body && typeof body === "object" && "data" in body) return body.data
  return body
}
