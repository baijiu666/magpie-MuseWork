import { abortError } from "./async.mjs"
import { ApiError, httpError, upstreamError } from "./errors.mjs"

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

function deviceHeaders(device = {}) {
  const headers = {}
  const id = String(device.id ?? "").trim()
  if (id) headers["X-Device-ID"] = id
  headers["X-Device-Type"] = "desktop"
  return headers
}

export function authHeaders(token, device = {}) {
  return {
    ...deviceHeaders(device),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

export function jsonHeaders(token, device = {}) {
  return { ...authHeaders(token, device), "Content-Type": "application/json" }
}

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

export async function requestJsonOrThrow(fetchImpl, url, options) {
  const { response, body } = await requestJson(fetchImpl, url, options)
  if (!response.ok) throw httpError(response.status, body)
  return unwrap(body)
}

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

export function unwrap(body) {
  if (body && typeof body === "object" && "data" in body) return body.data
  return body
}
