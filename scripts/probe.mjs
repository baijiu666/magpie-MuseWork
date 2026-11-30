import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { MuseWorkAuthPlugin } from "../index.mjs"
import { BASE, LOGIN_LABELS, PATHS } from "../src/constants.mjs"
import { SSELines } from "../src/sse.mjs"

if (!process.env.MAGPIE_CONFIG_DIR?.trim()) {
  const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-probe-"))
  process.env.MAGPIE_CONFIG_DIR = tempConfigDir
  process.on("exit", () => {
    try { fs.rmSync(tempConfigDir, { recursive: true, force: true }) } catch {}
  })
}

const cliArgs = new Set(process.argv.slice(2))
const pixelPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

const plugin = await MuseWorkAuthPlugin({}, {})
const loginMethod = plugin.auth.methods.find((candidate) => candidate.label === LOGIN_LABELS.local)
if (!loginMethod) throw new Error("没有可用的登录方式")
const authorizeFlow = await loginMethod.authorize()
const loginResult = await authorizeFlow.callback()
if (loginResult.type !== "success") {
  console.error("登录失败：", loginResult)
  process.exit(1)
}
console.log("登录：", { accountId: loginResult.accountId, uid: loginResult.uid, expires: new Date(loginResult.expires).toISOString() })

const getAuth = async () => loginResult
const loader = await plugin.auth.loader(getAuth)

const modelsResponse = await loader.fetch(new URL(PATHS.models, BASE).toString(), { method: "GET" })
if (!modelsResponse.ok) throw new Error(`模型目录 HTTP ${modelsResponse.status}`)
console.log("模型：", (await modelsResponse.json()).data.map((model) => `${model.id} (${model.name})`).join(", "))

const providerModels = await plugin.provider.models({}, { auth: loginResult })
console.log("provider.models：", Object.keys(providerModels).join(", "))

if (cliArgs.has("--usage")) {
  const usage = await plugin.auth.usage(getAuth)
  console.log("额度：", JSON.stringify(usage, null, 2))
}

const messages = [{ role: "user", content: "Say hi in one word." }]
if (cliArgs.has("--image")) {
  messages[0] = {
    role: "user",
    content: [
      { type: "text", text: "What color is this image? Answer in one word." },
      { type: "image_url", image_url: { url: `data:image/png;base64,${pixelPngBase64}` } },
    ],
  }
}

const requestBody = {
  model: "deepseek-v4-1-flash",
  stream: !cliArgs.has("--plain"),
  messages,
  reasoning_effort: "medium",
}

const response = await loader.fetch("https://museai.im/api/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(requestBody),
})
console.log("HTTP", response.status, response.headers.get("content-type"))
if (cliArgs.has("--plain")) {
  const responseText = await response.text()
  console.log("非流式：", responseText.slice(0, 2000))
} else {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const lines = new SSELines()
  let content = ""
  let reasoning = ""
  const consumeEventFrames = (events) => {
    for (const { event, data } of events) {
      if (!data || data === "[DONE]") continue
      let frame
      try { frame = JSON.parse(data) } catch { continue }
      if (event === "component.content" && frame.component_type === "reply") {
        content += frame.payload?.content_delta || frame.payload?.content || frame.payload?.delta || ""
      }
      if (event === "component.content" && frame.component_type === "reasoning") {
        reasoning += frame.payload?.delta || frame.payload?.content || frame.payload?.content_delta || ""
      }
    }
  }
  while (true) {
    const { done, value } = await reader.read()
    const chunk = decoder.decode(value, { stream: !done })
    if (chunk) process.stdout.write(chunk)
    consumeEventFrames(lines.push(chunk))
    if (done) {
      consumeEventFrames(lines.finish())
      break
    }
  }
  console.log("\n\n正文：", JSON.stringify(content))
  console.log("思考：", JSON.stringify(reasoning.slice(0, 200)))
}
