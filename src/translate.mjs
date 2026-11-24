// 上游 SSE → OpenAI chat.completion.chunk。
//
// MuseWork 的事件（2026-11-15 真机抓取）：
//   event: user.content      回显用户消息（忽略）
//   event: run.start         {run_id, group_id}
//   event: turn.start        {id, parent_id}
//   event: component.start   {component_type:"reply"|"reasoning"|"model_request"|"tool_call"|…}
//   event: component.content {component_type, payload:{content_delta|delta, …}}
//   event: component.end     {component_type:"reply", payload:{content, finish_reason?}}
//   event: turn.end          {component_type:"AGENT_TURN"}
//   event: run.end           {run_id}
//   event: session.idle      {session_id, stats_delta:{credits,…}}
//   event: error             {code:"BAD_REQUEST", message:"…"}
//
// 正文在 reply 的 content_delta；思考在 reasoning 的 delta。
// 工具调用（tool_call）直接转成标准 OpenAI tool_calls：tool_name → function.name，
// 流式 payload.content → function.arguments。注意：工具是**服务端执行**的，
// payload.response 才是结果，OpenAI tool_calls 不带 result。

import { businessError, upstreamError } from "./errors.mjs"

const KNOWN_FINISH = new Set(["stop", "length", "tool_calls", "content_filter", "function_call"])

function finishReasonOf(value) {
  const text = String(value ?? "").trim().toLowerCase()
  if (!text) return ""
  return KNOWN_FINISH.has(text) ? text : text === "max_tokens" ? "length" : "stop"
}

function textOf(value) {
  return typeof value === "string" ? value : ""
}

/** 同一个工具调用的 start/content/end 可用组件 id 或 group id 任一匹配。 */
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
    this.buffer = ""
    this.eventName = ""
    this.dataLines = []
    this.started = false
    this.finished = false
    this.ended = false
    this.finishReason = ""
    // 每条 reply 组件是否收到过增量（component.end 兜底按组件判断，不能看整轮）。
    this.replyIds = new Set()
    this.activeReplyId = ""
    // 上游工具调用（web_search / 画图 / 文件…）直接透传成标准 OpenAI tool_calls。
    this.toolCalls = new Map()
    this.usedToolIds = new Set()
    this.toolCallCount = 0
    // 非流式：不序列化 SSE 帧，直接把增量累积成 chat.completion。
    this.collect = collect === true
    this.acc = { content: "", reasoning: "", toolCalls: new Map() }
  }

  frame(value) {
    return this.collect ? "" : `data: ${JSON.stringify(value)}\n\n`
  }

  delta(delta) {
    if (this.collect) {
      if (typeof delta.content === "string") this.acc.content += delta.content
      if (typeof delta.reasoning_content === "string") this.acc.reasoning += delta.reasoning_content
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const index = Number.isInteger(call?.index) ? call.index : this.acc.toolCalls.size
        const item = this.acc.toolCalls.get(index) || { id: "", type: "function", function: { name: "", arguments: "" } }
        if (typeof call?.id === "string" && call.id) item.id = call.id
        if (typeof call?.function?.name === "string" && call.function.name) item.function.name = call.function.name
        if (typeof call?.function?.arguments === "string") item.function.arguments += call.function.arguments
        this.acc.toolCalls.set(index, item)
      }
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

  /** 上游开始一个工具调用。 */
  toolStart(data, out) {
    const payload = data?.payload && typeof data.payload === "object" ? data.payload : {}
    const name = textOf(payload.tool_name) || "tool"
    const keys = toolKeysOf(data)
    const key = keys[0] || `${name}#${this.toolCallCount}`
    const index = this.toolCallCount
    this.toolCallCount += 1
    const group = textOf(payload.tool_call_group_id)
    const baseId = group || String(data?.id || "") || key
    // 同一 group 可能包含多个工具调用；已发出过的 id 即使调用已结束也不能复用。
    const id = this.usedToolIds.has(baseId) ? `${baseId}#${index}` : baseId
    this.usedToolIds.add(id)
    const aliases = keys.length ? keys : [key]
    const entry = { index, id, name, args: "", keys: aliases }
    for (const alias of aliases) this.toolCalls.set(alias, entry)
    this.start(out)
    out.push(this.delta({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] }))
  }

  toolEntryOf(data) {
    const keys = toolKeysOf(data)
    for (const key of keys) {
      const entry = this.toolCalls.get(key)
      if (entry) return { entry, keys }
    }
    return null
  }

  /** 工具参数是流式 JSON 片段（payload.content）；对象参数直接序列化后透传。 */
  toolContent(data, out) {
    const found = this.toolEntryOf(data)
    const text = toolTextOf(data?.payload?.content)
    if (!found || !text) return
    found.entry.args += text
    out.push(this.delta({ tool_calls: [{ index: found.entry.index, function: { arguments: text } }] }))
  }

  /** 工具执行结束；payload.response 是服务端已经拿到的结果，OpenAI tool_calls 不带 result。 */
  toolEnd(data) {
    const found = this.toolEntryOf(data)
    if (!found) return
    for (const key of found.entry.keys) {
      if (this.toolCalls.get(key) === found.entry) this.toolCalls.delete(key)
    }
  }

  /** 喂一段字节解码后的文本，返回已经转好的 OpenAI 帧。 */
  push(text) {
    const out = []
    if (this.finished) return out
    this.buffer += String(text ?? "")
    let start = 0
    let index
    while ((index = this.buffer.indexOf("\n", start)) >= 0) {
      const line = this.buffer.slice(start, index).replace(/\r$/u, "")
      start = index + 1
      this.line(line, out)
      if (this.finished) break
    }
    if (start > 0) this.buffer = this.buffer.slice(start)
    return out
  }

  /** 上游断流时只冲刷完整事件，不把半截回答当成成功结束。 */
  finish() {
    const out = []
    if (this.finished) return out
    if (this.buffer.trim()) {
      this.line(this.buffer.replace(/\r$/u, ""), out)
      this.buffer = ""
    }
    this.dispatch(out)
    if (!this.ended) {
      this.finished = true
      throw upstreamError("MuseWork 响应流在 session.idle 前中断", 502)
    }
    this.finalize(out)
    return out
  }

  line(line, out) {
    if (this.finished) return
    if (!line) { this.dispatch(out); return }
    if (line.startsWith(":")) return
    if (line.startsWith("id:")) return
    if (line.startsWith("event:")) { this.eventName = line.slice(6).trim(); return }
    if (line.startsWith("data:")) {
      this.dataLines.push(line.slice(5).trimStart())
    }
  }

  dispatch(out) {
    const event = this.eventName
    const payloadText = this.dataLines.join("\n")
    this.eventName = ""
    this.dataLines = []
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
        // component.end 的 payload.content 是完整正文；如果前面没收到增量，补一帧。
        const full = textOf(data?.payload?.content)
        const replyId = String(data?.id || "")
        const seen = this.replyIds.has(replyId) || (replyId === "" && this.replyIds.has(this.activeReplyId))
        if (full && !seen) {
          this.start(out)
          this.replyIds.add(replyId)
          out.push(this.delta({ content: full }))
        }
      } else if (data?.component_type === "tool_call") {
        this.toolEnd(data)
      }
      return
    }

    if (event === "session.idle") { this.ended = true; this.finalize(out); return }
    // user.content / turn.start / turn.end / 其他：忽略
  }

  finalize(out) {
    if (this.finished) return out
    this.finished = true
    this.start(out)
    // 上游工具已在服务端执行，不能让客户端误以为还要回传工具结果。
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

  /** 非流式：把 collect 的增量组装成 chat.completion。 */
  toCompletion(model = this.model) {
    const hasTools = this.acc.toolCalls.size > 0
    const message = { role: "assistant", content: this.acc.content || (hasTools ? null : "") }
    if (this.acc.reasoning) message.reasoning_content = this.acc.reasoning
    if (hasTools) {
      message.tool_calls = [...this.acc.toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, value]) => value)
    }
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

