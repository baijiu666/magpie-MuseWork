import { businessError, upstreamError } from "./errors.mjs"
import { SSELines } from "./sse.mjs"

const KNOWN_FINISH = new Set(["stop", "length", "content_filter"])

function finishReasonOf(value) {
  const text = String(value ?? "").trim().toLowerCase()
  if (!text) return ""
  if (text === "tool_calls" || text === "function_call") return "stop"
  return KNOWN_FINISH.has(text) ? text : text === "max_tokens" ? "length" : "stop"
}

function textOf(value) {
  return typeof value === "string" ? value : ""
}

function toolKeysOf(data) {
  const payload = data?.payload && typeof data.payload === "object" ? data.payload : {}
  return [...new Set([data?.id, payload.tool_call_group_id].map((value) => String(value || "")).filter(Boolean))]
}

function toolTextOf(value) {
  if (typeof value === "string") return value
  if (value == null) return ""
  try { return JSON.stringify(value) } catch { return "" }
}

export class MuseTranslator {
  constructor(model, { collect = false } = {}) {
    this.model = String(model || "")
    this.created = Math.floor(Date.now() / 1000)
    this.id = `chatcmpl-musework-${this.created}-${Math.random().toString(36).slice(2, 8)}`
    this.lines = new SSELines()
    this.started = false
    this.finished = false
    this.ended = false
    this.finishReason = ""
    this.replyIds = new Set()
    this.activeReplyId = ""
    this.toolCalls = new Map()
    this.toolCallCount = 0
    this.collect = collect === true
    this.acc = { content: "", reasoning: "" }
  }

  frame(value) {
    return this.collect ? "" : `data: ${JSON.stringify(value)}\n\n`
  }

  delta(delta) {
    if (this.collect) {
      if (typeof delta.content === "string") this.acc.content += delta.content
      if (typeof delta.reasoning_content === "string") this.acc.reasoning += delta.reasoning_content
      return ""
    }
    return this.frame({
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: null }],
    })
  }

  start(out) {
    if (this.started) return
    this.started = true
    out.push(this.delta({ role: "assistant", content: "" }))
  }

  toolStart(data, out) {
    const payload = data?.payload && typeof data.payload === "object" ? data.payload : {}
    const name = textOf(payload.tool_name) || "tool"
    const keys = toolKeysOf(data)
    const key = keys[0] || `${name}#${this.toolCallCount}`
    this.toolCallCount += 1
    const aliases = keys.length ? keys : [key]
    const entry = { name, keys: aliases }
    for (const alias of aliases) this.toolCalls.set(alias, entry)
    this.start(out)
    out.push(this.delta({ reasoning_content: `\n🔧 ${name} ` }))
  }

  toolEntryOf(data) {
    for (const key of toolKeysOf(data)) {
      const entry = this.toolCalls.get(key)
      if (entry) return entry
    }
    return null
  }

  toolContent(data, out) {
    const entry = this.toolEntryOf(data)
    const text = toolTextOf(data?.payload?.content)
    if (!entry || !text) return
    out.push(this.delta({ reasoning_content: text }))
  }

  toolEnd(data, out) {
    const entry = this.toolEntryOf(data)
    if (!entry) return
    for (const key of entry.keys) {
      if (this.toolCalls.get(key) === entry) this.toolCalls.delete(key)
    }
    const response = textOf(data?.payload?.response)
    const preview = response ? response.replace(/\s+/gu, " ").slice(0, 160) : ""
    out.push(this.delta({ reasoning_content: `\n${preview ? `→ ${preview}…` : "→ 完成"}\n` }))
  }

  push(text) {
    const out = []
    if (this.finished) return out
    for (const event of this.lines.push(text)) {
      this.dispatch(event, out)
      if (this.finished) break
    }
    return out
  }

  finish() {
    const out = []
    if (this.finished) return out
    for (const event of this.lines.finish()) {
      this.dispatch(event, out)
      if (this.finished) break
    }
    if (!this.ended) {
      this.finished = true
      throw upstreamError("MuseWork 响应流在 session.idle 前中断", 502)
    }
    this.finalize(out)
    return out
  }

  dispatch({ event, data: payloadText }, out) {
    if (!event && !payloadText) return

    let data = null
    if (payloadText) {
      try {
        data = JSON.parse(payloadText)
      } catch {
        throw upstreamError(`MuseWork 上游返回了无法解析的 SSE 数据帧：${payloadText.slice(0, 120)}`, 502)
      }
    }

    if (event === "error") {
      this.finished = true
      const code = typeof data?.code === "string" ? data.code : ""
      const message = typeof data?.message === "string" && data.message ? data.message : "上游错误"
      throw businessError(code, message)
    }

    if (event === "component.start") {
      if (data?.component_type === "reply") {
        this.activeReplyId = String(data?.id || "")
        this.start(out)
      }
      else if (data?.component_type === "tool_call") this.toolStart(data, out)
      return
    }

    if (event === "component.content") {
      const type = data?.component_type
      const payload = data?.payload && typeof data.payload === "object" ? data.payload : {}
      if (type === "reply") {
        const text = textOf(payload.content_delta) || textOf(payload.content) || textOf(payload.delta)
        if (text) {
          this.start(out)
          this.activeReplyId = String(data?.id || "")
          this.replyIds.add(this.activeReplyId)
          out.push(this.delta({ content: text }))
        }
      } else if (type === "reasoning") {
        const text = textOf(payload.delta) || textOf(payload.content) || textOf(payload.content_delta)
        if (text) {
          this.start(out)
          out.push(this.delta({ reasoning_content: text }))
        }
      } else if (type === "tool_call") {
        this.toolContent(data, out)
      }
      return
    }

    if (event === "component.end") {
      if (data?.component_type === "reply") {
        const reason = finishReasonOf(data?.payload?.finish_reason)
        if (reason) this.finishReason = reason
        const full = textOf(data?.payload?.content)
        const replyId = String(data?.id || "")
        const seen = this.replyIds.has(replyId) || (replyId === "" && this.replyIds.has(this.activeReplyId))
        if (full && !seen) {
          this.start(out)
          this.replyIds.add(replyId)
          out.push(this.delta({ content: full }))
        }
      } else if (data?.component_type === "tool_call") {
        this.toolEnd(data, out)
      }
      return
    }

    if (event === "session.idle") { this.ended = true; this.finalize(out); return }
  }

  finalize(out) {
    if (this.finished) return out
    this.finished = true
    this.start(out)
    const finish = this.finishReason || "stop"
    out.push(this.frame({
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
    }))
    if (!this.collect) out.push("data: [DONE]\n\n")
    return out
  }

  toCompletion(model = this.model) {
    const message = { role: "assistant", content: this.acc.content }
    if (this.acc.reasoning) message.reasoning_content = this.acc.reasoning
    const finish = this.finishReason || "stop"
    return {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model,
      choices: [{ index: 0, message, finish_reason: finish }],
    }
  }

  get done() {
    return this.finished
  }
}
