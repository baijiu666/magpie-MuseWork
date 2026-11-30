// SSE 行解析：只拆事件名与 data；JSON 与业务语义留给调用方。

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
    if (!this.buffer) return this.flush()
    const line = this.buffer.replace(/\r$/u, "")
    this.buffer = ""
    if (line.startsWith("event:")) this.event = line.slice(6).trim()
    else if (line.startsWith("data:")) this.data.push(line.slice(5).trimStart())
    // 注释 / id / 未知字段都忽略，但不能丢掉已经累积的事件。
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
