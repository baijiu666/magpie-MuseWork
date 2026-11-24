// 对话主链路：建会话 → POST /api/v1/chat/completions → 转 SSE。
//
// 上游是**有状态**的智能体：会话里保留历史，content 只放「这一轮用户说了什么」。
// magpie 每次请求都带完整 messages，所以这里把整段对话压平成一条用户消息
// （带角色标记），并且**每个请求新建一个会话、结束即删**：
//   · 不污染用户在 MuseWork 客户端里的会话列表；
//   · 不同 magpie 会话之间不会串上下文；
//   · 失败重试天然是干净的一轮。

import { sleep } from "./async.mjs"
import { BASE, PATHS, REASONING_EFFORTS } from "./constants.mjs"
import { chatErrorStatus, errorCode, httpError, isAuthFailure, upstreamError } from "./errors.mjs"
import { authHeaders, jsonHeaders, readLimitedText, requestJson, unwrap } from "./http.mjs"
import { MuseTranslator } from "./translate.mjs"

const LABELS = Object.freeze({
  system: "【系统提示】",
  developer: "【系统提示】",
  user: "【用户】",
  assistant: "【助手】",
  tool: "【工具结果】",
  function: "【工具结果】",
})

const MAX_CONTENT_CHARS = 1_000_000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_IMAGE_URL_CHARS = 8 * 1024

function textOf(value) {
  return typeof value === "string" ? value : ""
}

function base64Bytes(text) {
  if (!text) return 0
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((text.length * 3) / 4) - padding)
}

function parseImageUrl(url) {
  const text = String(url ?? "").trim()
  if (!text) return null
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/iu.exec(text)
  if (match) {
    const data = match[2].replace(/\s+/gu, "")
    const bytes = base64Bytes(data)
    if (bytes > MAX_IMAGE_BYTES) {
      throw upstreamError(`单张图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MiB 上限`, 400, { code: "invalid_request" })
    }
    return { source: { data, media_type: match[1].toLowerCase() }, bytes }
  }
  if (/^https?:\/\//iu.test(text)) {
    if (text.length > MAX_IMAGE_URL_CHARS) {
      throw upstreamError(`图片 URL 超过 ${MAX_IMAGE_URL_CHARS} 字符上限`, 400, { code: "invalid_request" })
    }
    return { source: { url: text }, bytes: 0 }
  }
  throw upstreamError("图片 URL 不受支持（只接受 data:image 或 http/https）", 400, { code: "invalid_request" })
}

/**
 * OpenAI messages → MuseWork content 块。
 * 纯单轮 user 消息保持原文（不带角色标记）；多轮/系统提示带【角色】前缀。
 */
export function buildContent(messages) {
  const list = Array.isArray(messages) ? messages.filter((item) => item && typeof item === "object") : []
  const blocks = []
  let index = 0
  let imageBytes = 0

  const pushText = (value) => {
    const text = String(value ?? "")
    if (!text.trim()) return
    const last = blocks[blocks.length - 1]
    if (last && last.type === "text") {
      last.text += `\n\n${text}`
      return
    }
    blocks.push({ id: `text-${index += 1}`, type: "text", text })
  }

  const pushImage = (url) => {
    const parsed = parseImageUrl(url)
    if (!parsed) return
    imageBytes += parsed.bytes
    if (imageBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw upstreamError(`对话中的图片总计超过 ${MAX_TOTAL_IMAGE_BYTES / 1024 / 1024} MiB 上限`, 400, {
        code: "invalid_request",
      })
    }
    blocks.push({
      id: `image-${index += 1}`,
      type: "image",
      image: { source: parsed.source, title: "image" },
    })
  }

  const onlyUser = list.length === 1 && String(list[0].role ?? "").toLowerCase() === "user"

  for (const message of list) {
    const role = String(message.role ?? "user").toLowerCase()
    const label = onlyUser ? "" : (LABELS[role] ?? `【${role}】`)
    const pieces = []
    let buffer = ""
    const flush = () => {
      const text = buffer.trim()
      buffer = ""
      if (text) pieces.push({ type: "text", text })
    }
    const addImage = (url) => {
      if (!url) return
      flush()
      pieces.push({ type: "image", url })
    }
    const content = message.content

    if (typeof content === "string") {
      buffer = content
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue
        if (part.type === "text" && typeof part.text === "string") {
          buffer += `${buffer ? "\n" : ""}${part.text}`
        } else if (part.type === "image_url") {
          addImage(typeof part.image_url === "string" ? part.image_url : textOf(part.image_url?.url))
        } else if (part.type === "input_image" && typeof part.image_url === "string") {
          addImage(part.image_url)
        } else if (part.type === "image" && typeof part.image === "string") {
          addImage(part.image)
        }
      }
    } else if (content && typeof content === "object" && typeof content.text === "string") {
      buffer = content.text
    }
    flush()

    // 回放上一轮 assistant 的工具调用（否则工具会话的历史只剩结果，模型不知道调了什么）。
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const calls = message.tool_calls.map((call) => {
        const name = typeof call?.function?.name === "string" && call.function.name ? call.function.name : "tool"
        const args = typeof call?.function?.arguments === "string" ? call.function.arguments : "{}"
        return `调用 ${name}(${args})`
      }).join("\n")
      if (calls) pieces.push({ type: "text", text: calls })
    }

    // 按原始顺序落块：文本/图片交错时不再把图片统一挪到最后。
    let labelled = false
    for (const piece of pieces) {
      if (piece.type === "image") {
        pushImage(piece.url)
        continue
      }
      const text = !labelled && label ? `${label}\n${piece.text}` : piece.text
      labelled = true
      pushText(text)
    }
  }

  const total = blocks.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 256), 0)
  if (total > MAX_CONTENT_CHARS) {
    throw upstreamError(`对话内容超过 MuseWork 单轮上限（约 ${Math.round(MAX_CONTENT_CHARS / 1000)}k 字符），请开启新会话`, 400, {
      code: "invalid_request",
    })
  }
  return blocks
}

/** 请求体里各种可能的思考档位写法 → 上游 reasoning_effort。 */
export function reasoningEffortOf(body, fallback = "medium") {
  const raw = body?.reasoning_effort
    ?? body?.reasoning?.effort
    ?? body?.providerOptions?.musework?.reasoningEffort
    ?? body?.provider_options?.musework?.reasoning_effort
  const text = String(raw ?? "").trim().toLowerCase()
  if (!text) return fallback
  const normalized = text.replace(/-/gu, "_")
  return REASONING_EFFORTS.includes(normalized) ? normalized : fallback
}

let cachedTimezone = null

export function timezoneOf() {
  if (cachedTimezone !== null) return cachedTimezone
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    cachedTimezone = typeof tz === "string" && tz && tz.length <= 64 && !/[\r\n]/u.test(tz) ? tz : ""
  } catch {
    cachedTimezone = ""
  }
  return cachedTimezone
}

/** POST /api/v1/sessions */
export async function createSession(fetchImpl, { token, device, agentId, channelId, modelKey, reasoningEffort, signal } = {}) {
  const { response, body } = await requestJson(fetchImpl, `${BASE}${PATHS.sessions}`, {
    method: "POST",
    headers: jsonHeaders(token, device),
    body: JSON.stringify({
      agent_id: agentId,
      channel_id: channelId,
      ...(modelKey ? { model_key: modelKey } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    }),
    signal,
    timeoutMs: 30_000,
    maxBytes: 1024 * 1024,
  })
  if (!response.ok) throw httpError(response.status, body)
  const data = unwrap(body)
  const sessionId = typeof data?.session_id === "string" ? data.session_id.trim() : ""
  if (!sessionId) throw upstreamError("MuseWork 建会话没有返回 session_id（响应形状变了）", 502, { internal: true })
  return {
    sessionId,
    channelId: typeof data?.channel_id === "string" && data.channel_id ? data.channel_id : channelId,
    agentId: typeof data?.agent_id === "string" && data.agent_id ? data.agent_id : agentId,
  }
}

/** 尽力删除会话（可等待；失败吞掉，不影响结果）。5 秒超时，避免卡住闸门。 */
export async function deleteSession(fetchImpl, { token, device, sessionId } = {}) {
  if (!sessionId) return
  try {
    await requestJson(fetchImpl, `${BASE}${PATHS.sessions}/${encodeURIComponent(sessionId)}/delete`, {
      method: "POST",
      headers: authHeaders(token, device),
      timeoutMs: 5_000,
    })
  } catch {
    // 删不掉不影响本轮结果
  }
}

/** 并发会话上限：上游回 CONCURRENT_SESSION_LIMIT_EXCEEDED（HTTP 200 + SSE error 帧）。 */
export function isConcurrencyLimit(error) {
  const code = String(error?.upstreamCode || error?.code || "").toUpperCase()
  if (code) return /CONCURRENT/.test(code)
  const status = Number(error?.status) || 0
  if (status === 409) return true // 没有业务码的 409：保守按并发处理
  return /CONCURRENT/.test(String(error?.message || ""))
}

const MAX_ATTEMPTS = 3
const STREAM_IDLE_MS = 120_000
const ERROR_BODY_MAX_BYTES = 64 * 1024

/**
 * 读一条 SSE 流并喂给 translator。
 * onError 返回 true 表示“可以重试”，pump 会停止；否则异常继续上抛。
 * 上游超过 idleMs 没发任何字节就中止，避免静默流永久占住账号闸门。
 */
async function pumpStream({ reader, translator, onFrames, onError, idleMs = STREAM_IDLE_MS, onIdle, beforeRead }) {
  const decoder = new TextDecoder()
  let idleTimer = null
  let idle = null
  const armIdle = () => {
    clearTimeout(idleTimer)
    idle = null
    if (idleMs <= 0) return
    const label = idleMs >= 1000 ? `${Math.round(idleMs / 1000)} 秒` : `${idleMs} 毫秒`
    idle = new Promise((_, reject) => {
      idleTimer = setTimeout(() => {
        const error = upstreamError(`MuseWork 上游超过 ${label}没有返回数据`, 504, { idle: true })
        reject(error)
        try { onIdle?.(error) } catch {}
      }, idleMs)
    })
  }
  try {
    while (!translator.done) {
      // 客户端背压等待不属于上游静默：暂停读取时必须停止 idle 计时。
      clearTimeout(idleTimer)
      idleTimer = null
      idle = null
      await beforeRead?.()
      if (translator.done) break
      armIdle()
      const { done, value } = idle ? await Promise.race([reader.read(), idle]) : await reader.read()
      if (done) {
        try {
          onFrames(translator.push(decoder.decode()))
        } catch (error) {
          if (onError?.(error)) return
          throw error
        }
        break
      }
      try {
        onFrames(translator.push(decoder.decode(value, { stream: true })))
      } catch (error) {
        if (onError?.(error)) break
        throw error
      }
    }
    if (!translator.done) {
      try {
        onFrames(translator.finish())
      } catch (error) {
        if (onError?.(error)) return
        throw error
      }
    }
  } finally {
    clearTimeout(idleTimer)
  }
}

/** POST /api/v1/chat/completions（返回原始 Response）；连接超时 30s，正文流不设总超时。 */
export async function requestChat(fetchImpl, {
  token, device, payload, signal, connectTimeoutMs = 30_000,
} = {}) {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(upstreamError("MuseWork 上游连接超时", 504, { idle: true })),
    connectTimeoutMs,
  )
  timer.unref?.()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  try {
    let response
    try {
      response = await fetchImpl(`${BASE}${PATHS.chat}`, {
        method: "POST",
        headers: {
          ...authHeaders(token, device),
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(payload),
        signal: combined,
      })
    } catch (error) {
      if (controller.signal.aborted && !signal?.aborted) {
        throw controller.signal.reason instanceof Error ? controller.signal.reason : error
      }
      throw error
    }
    if (!response.ok) {
      const text = await readLimitedText(response, ERROR_BODY_MAX_BYTES).catch(() => "")
      let parsed = null
      try { parsed = text ? JSON.parse(text) : null } catch { parsed = null }
      throw httpError(response.status, parsed ?? text)
    }
    if (!response.body) throw upstreamError("MuseWork 上游没有返回响应体", 503)
    return response
  } finally {
    // 头已经回来就撤掉连接计时器；正文可以流很久。
    clearTimeout(timer)
  }
}

/**
 * 发一轮对话，返回 OpenAI 兼容的 Response。
 * stream=false 时把整条流折叠成 chat.completion。
 *
 * 并发：上游套餐有 max_concurrent_sessions（免费 1）。超过时回
 * CONCURRENT_SESSION_LIMIT_EXCEEDED；这里在**还没往外发任何正文**时
 * 退避重试（1s / 2s），并用 onDone 把账号级闸门释放掉。
 */
export async function museChat({
  fetchImpl,
  token,
  device,
  agentId,
  channelId,
  modelKey,
  reasoningEffort,
  body,
  content: preparedContent,
  stream,
  signal,
  onDone,
  idleMs = STREAM_IDLE_MS,
  retryBaseMs = 1000,
  clientStallMs = 5 * 60_000,
  onAuthFailure,
}) {
  const content = preparedContent ?? buildContent(body?.messages)
  if (!content.length) throw upstreamError("messages 不能为空", 400, { code: "invalid_request" })
  const userTimezone = timezoneOf()
  const encoder = new TextEncoder()

  let released = false
  const release = () => {
    if (released) return
    released = true
    try { onDone?.() } catch {}
  }

  /** 建会话 + 发请求；任一步失败都删掉刚建的会话。 */
  const openTurn = async (turnSignal = signal) => {
    const session = await createSession(fetchImpl, {
      token, device, agentId, channelId, modelKey, reasoningEffort, signal: turnSignal,
    })
    try {
      const response = await requestChat(fetchImpl, {
        token,
        device,
        signal: turnSignal,
        payload: {
          session_id: session.sessionId,
          channel_id: session.channelId,
          agent_id: session.agentId,
          content,
          subscribe_stream: true,
          ...(modelKey ? { model_key: modelKey } : {}),
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(userTimezone ? { user_timezone: userTimezone } : {}),
        },
      })
      return { session, response }
    } catch (error) {
      await deleteSession(fetchImpl, { token, device, sessionId: session.sessionId })
      throw error
    }
  }

  let authFailure = null
  const notifyAuthFailure = (error) => {
    if (!error || !isAuthFailure(error)) return
    try { onAuthFailure?.(error) } catch {}
  }

  if (!stream) {
    const collectController = new AbortController()
    const collectSignal = signal
      ? AbortSignal.any([signal, collectController.signal])
      : collectController.signal
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const { session, response } = await openTurn(collectSignal)
          // collect 模式：不序列化 SSE 帧，直接累积成 chat.completion。
          const translator = new MuseTranslator(modelKey, { collect: true })
          const reader = response.body.getReader()
          try {
            await pumpStream({
              reader,
              translator,
              onFrames: () => {},
              idleMs,
              onIdle: (error) => collectController.abort(error),
            })
          } finally {
            try { await reader.cancel() } catch {}
            await deleteSession(fetchImpl, { token, device, sessionId: session.sessionId })
          }
          return new Response(JSON.stringify(translator.toCompletion(modelKey)), {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          })
        } catch (error) {
          // 非流式：整轮都没往外发，重试永远安全。
          if (isConcurrencyLimit(error) && attempt < MAX_ATTEMPTS && !signal?.aborted) {
            await sleep(retryBaseMs * attempt, signal)
            continue
          }
          if (isAuthFailure(error)) authFailure = error
          throw error
        }
      }
    } finally {
      release()
      notifyAuthFailure(authFailure)
    }
  }

  // ── 流式：先开回合，HTTP 层错误保留状态码 ──
  // 本轮内部取消源：客户端取消响应流时用它 abort 上游 fetch，
  // 否则上游智能体会继续跑完并扣积分（实测「中断也扣」）。
  // 整轮共用一个取消源：重试时不能换成一个没接到客户端取消的新控制器。
  const turnController = new AbortController()
  const turnSignal = () => (signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal)
  let cancelled = false
  let activeReader = null

  // attempt = 已尝试的 turn 数；所有路径共享同一个 1s/2s 预算，最多 3 个 turn。
  let attempt = 1
  const openNextTurn = async () => {
    while (true) {
      const activeSignal = turnSignal()
      try {
        if (cancelled) turnController.abort(new Error("客户端已取消"))
        activeSignal.throwIfAborted()
        return await openTurn(activeSignal)
      } catch (error) {
        if (isConcurrencyLimit(error) && attempt < MAX_ATTEMPTS && !cancelled && !activeSignal.aborted) {
          await sleep(retryBaseMs * attempt, activeSignal)
          attempt += 1
          continue
        }
        throw error
      }
    }
  }

  let turn
  try {
    turn = await openNextTurn()
  } catch (error) {
    release()
    throw error
  }

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    release()
  }

  // 下游队列满时不要再从上游读，避免慢客户端把整段回答堆在内存里。
  let demandResolve = null
  const releaseDemand = () => {
    const resolve = demandResolve
    demandResolve = null
    resolve?.()
  }

  const streamBody = new ReadableStream({
    start(controller) {
      const emit = (frames) => {
        if (cancelled) return
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
      }
      const waitForDemand = () => {
        if (cancelled || controller.desiredSize === null || controller.desiredSize > 0) {
          return Promise.resolve()
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            demandResolve = null
            const error = upstreamError("客户端长时间未读取响应，已中止本轮", 504, { idle: true })
            try { turnController.abort(error) } catch {}
            reject(error)
          }, clientStallMs)
          demandResolve = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      }
      const run = async () => {
        try {
          let current = turn
          while (true) {
            let retry = false
            const translator = new MuseTranslator(modelKey)
            const reader = current.response.body.getReader()
            activeReader = reader
            try {
              await pumpStream({
                reader,
                translator,
                onFrames: emit,
                idleMs,
                beforeRead: waitForDemand,
                onIdle: (error) => turnController.abort(error),
                onError: (error) => {
                  // 还没往外发过任何帧 → 可以安全重试；已经发过正文就如实报错。
                  if (!translator.started && !cancelled && !signal?.aborted
                      && isConcurrencyLimit(error) && attempt < MAX_ATTEMPTS) {
                    retry = true
                    return true
                  }
                  return false
                },
              })
            } finally {
              activeReader = null
              try { await reader.cancel() } catch {}
              await deleteSession(fetchImpl, { token, device, sessionId: current.session.sessionId })
            }

            if (!retry) break
            // 重试前后都检查取消，删除会话期间取消也不能再开新会话。
            if (cancelled) break
            await sleep(retryBaseMs * attempt, turnSignal())
            if (cancelled) break
            attempt += 1
            current = await openNextTurn()
          }
        } catch (error) {
          if (isAuthFailure(error)) authFailure = error
          if (!signal?.aborted && !cancelled) {
            try {
              const status = chatErrorStatus(error)
              const code = errorCode(error)
              const payload = {
                error: {
                  message: error?.message || String(error),
                  type: status >= 500 ? "upstream_error" : "invalid_request_error",
                  code,
                  status,
                },
              }
              emit([`data: ${JSON.stringify(payload)}\n\n`])
            } catch {}
          }
        } finally {
          releaseDemand()
          try { controller.close() } catch {}
          close()
          notifyAuthFailure(authFailure)
        }
      }
      // start 必须同步完成，pull 才会在消费者读取时触发。
      run().catch((error) => {
        try { controller.error(error) } catch {}
        releaseDemand()
        close()
      })
    },
    pull() {
      releaseDemand()
    },
    cancel() {
      // 取消立即返回；后台删完旧会话后才释放账号槽位，不阻塞客户端退出。
      cancelled = true
      releaseDemand()
      try { turnController.abort(new Error("客户端已取消")) } catch {}
      try { activeReader?.cancel?.().catch(() => {}) } catch {}
    },
  })

  return new Response(streamBody, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  })
}
