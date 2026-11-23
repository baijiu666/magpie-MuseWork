// 小文件与流式文本工具：读 JSON 失败（缺失 / 空文件 / 损坏）一律返回 null，
// 由调用方决定回退方式，不抛错。

import fs from "node:fs"

export function readJsonFile(file) {
  try {
    const text = fs.readFileSync(file, "utf8")
    if (!text.trim()) return null
    const value = JSON.parse(text)
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

/** 只拆 SSE 行与事件；JSON / 业务语义留给翻译器或取证脚本。 */
export class SSELines {
  constructor() {
    this.buffer = ""
    this.event = ""
    this.data = []
  }

  push(text) {
    this.buffer += String(text ?? "")
    const events = []
    let index
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/u, "")
      this.buffer = this.buffer.slice(index + 1)
      if (line) {
        if (line.startsWith(":") || line.startsWith("id:")) continue
        if (line.startsWith("event:")) this.event = line.slice(6).trim()
        else if (line.startsWith("data:")) this.data.push(line.slice(5).trimStart())
        continue
      }
      this.flush(events)
    }
    return events
  }

  finish() {
    if (!this.buffer) return []
    const line = this.buffer.replace(/\r$/u, "")
    this.buffer = ""
    if (line.startsWith("event:")) this.event = line.slice(6).trim()
    else if (line.startsWith("data:")) this.data.push(line.slice(5).trimStart())
    else if (!line.startsWith(":") && !line.startsWith("id:")) return []
    return this.flush()
  }

  flush(out = []) {
    if (!this.event && !this.data.length) return out
    out.push({ event: this.event, data: this.data.join("\n") })
    this.event = ""
    this.data = []
    return out
  }
}
