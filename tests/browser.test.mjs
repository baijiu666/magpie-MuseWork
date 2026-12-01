import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { browserCandidates, chromiumLogin, findBrowser, mergePageRefresh, parseMusaAuth, refreshTokenOf } from "../src/browser.mjs"

const ACCESS = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoiOTI3OTQ3Mjk0ODMifQ.sig"

test("parseMusaAuth 解析 localStorage.musa_auth", () => {
  const cred = parseMusaAuth(JSON.stringify({ access_token: ACCESS, expires_at: 1826223278000 }), "10000000001")
  assert.equal(cred.access, ACCESS)
  assert.equal(cred.expires, 1826223278000)
  assert.equal(cred.uid, "10000000001")
  assert.equal(cred.source, "browser")
  assert.equal(cred.refresh, "")
})

test("parseMusaAuth 拒绝空值 / 非法 / 非 JWT", () => {
  assert.equal(parseMusaAuth(null), null)
  assert.equal(parseMusaAuth(""), null)
  assert.equal(parseMusaAuth("not-json"), null)
  assert.equal(parseMusaAuth(JSON.stringify({})), null)
  assert.equal(parseMusaAuth(JSON.stringify({ access_token: "abc" })), null)
  assert.equal(parseMusaAuth(JSON.stringify({ access_token: "" })), null)
  assert.equal(parseMusaAuth(JSON.stringify([1, 2])), null)
})

test("parseMusaAuth 缺 expires_at 时用 JWT exp（没有 exp 则为 0）", () => {
  const cred = parseMusaAuth(JSON.stringify({ access_token: ACCESS }))
  assert.equal(cred.expires, 0)
  assert.equal(cred.uid, "92794729483")
})

test("MAGPIE_MUSEWORK_BROWSER 覆盖候选列表", () => {
  const candidates = browserCandidates("linux", { MAGPIE_MUSEWORK_BROWSER: "/opt/custom/chrome" })
  assert.equal(candidates[0], "/opt/custom/chrome")
})

test("findBrowser 常见路径优先，找不到再翻注册表（可注入）", () => {
  const override = findBrowser(
    "win32",
    { MAGPIE_MUSEWORK_BROWSER: "C:\\custom\\chrome.exe" },
    () => "",
    (file) => file === "C:\\custom\\chrome.exe",
  )
  assert.equal(override, "C:\\custom\\chrome.exe")

  const looked = []
  const fromRegistry = findBrowser(
    "win32",
    { PROGRAMFILES: "C:\\PF" },
    (exe) => {
      looked.push(exe)
      return exe === "QQBrowser.exe" ? "C:\\QQ\\QQBrowser.exe" : ""
    },
    () => false,
  )
  assert.equal(fromRegistry, "C:\\QQ\\QQBrowser.exe")
  assert.ok(looked.includes("chrome.exe"))
})

test("常见浏览器路径命中时不查注册表", () => {
  let registryCalls = 0
  const found = findBrowser(
    "win32",
    { MAGPIE_MUSEWORK_BROWSER: "C:\\custom\\chrome.exe" },
    () => { registryCalls += 1; return "C:\\other\\browser.exe" },
    (file) => file === "C:\\custom\\chrome.exe",
  )
  assert.equal(found, "C:\\custom\\chrome.exe")
  assert.equal(registryCalls, 0)
})

test("findBrowser 在 Linux 使用注入的 PATH 查找浏览器", {
  skip: process.platform === "win32" ? "Windows 盘符冒号无法模拟 POSIX PATH" : false,
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "musework-browser-bin-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const expected = path.join(dir, "google-chrome")
  fs.writeFileSync(expected, "")
  const found = findBrowser("linux", { PATH: dir }, () => "")
  assert.equal(found, expected)
})

test("findBrowser 返回字符串（找不到也不能抛）", () => {
  const found = findBrowser("linux", process.env, () => "", () => false)
  assert.equal(found, "")
})

test("浏览器发现结果缓存，第二次不再查文件或注册表", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "musework-browser-cache-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, "chrome.exe")
  fs.writeFileSync(file, "")
  const env = { MAGPIE_MUSEWORK_BROWSER: file }
  assert.equal(findBrowser("win32", env), file)
  fs.rmSync(file)
  assert.notEqual(findBrowser("win32", env), file)
})

test("浏览器未找到的负结果不永久缓存", {
  skip: process.platform === "win32" ? "Windows 盘符冒号无法模拟 POSIX PATH，且注册表会找到真实浏览器" : false,
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "musework-browser-negative-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, "google-chrome")
  const env = { PATH: dir }
  assert.equal(findBrowser("linux", env), "")
  fs.writeFileSync(file, "")
  assert.equal(findBrowser("linux", env), file)
})

test("关闭临时浏览器窗口立即结束登录，不等 5 分钟", async () => {
  const child = new EventEmitter()
  Object.assign(child, { pid: null, exitCode: null, signalCode: null })
  child.kill = () => { child.exitCode = 0; child.emit("exit", 0); return true }
  let profile = ""
  const spawnImpl = (_exe, args) => {
    profile = args[0].slice("--user-data-dir=".length)
    fs.writeFileSync(path.join(profile, "DevToolsActivePort"), "9222\n")
    return child
  }
  let fetches = 0
  await assert.rejects(
    chromiumLogin({
      browser: "fake-browser", url: "https://museai.im/chat", timeoutMs: 60_000,
      spawnImpl,
      sleepImpl: async () => {},
      fetchDebug: async () => {
        fetches += 1
        if (fetches === 1) {
          child.exitCode = 0
          child.emit("exit", 0)
        }
        throw new Error("debug port closed")
      },
    }),
    /浏览器已关闭/,
  )
  assert.equal(fs.existsSync(profile), false)
})

test("页面 cookie 无 refresh 时保留 localStorage 里的 refresh", () => {
  const cred = { refresh: "from-localstorage" }
  mergePageRefresh(cred, [])
  assert.equal(cred.refresh, "from-localstorage")
  mergePageRefresh(cred, [{ name: "refresh_token", value: "from-cookie", domain: ".museai.im" }])
  assert.equal(cred.refresh, "from-cookie")
})

test("浏览器启动失败是受控拒绝，不留下未处理 error", async () => {
  await assert.rejects(
    chromiumLogin({ browser: "D:\\definitely-missing-musework-browser.exe", url: "https://museai.im/chat", timeoutMs: 1000 }),
    /ENOENT/,
  )
})

test("CDP 无响应时取消登录会终止假浏览器并删除临时 profile", async (t) => {
  const OriginalWebSocket = globalThis.WebSocket
  const sockets = []
  globalThis.WebSocket = class {
    constructor() { sockets.push(this) }
    close() { this.onclose?.() }
    send() {}
  }
  t.after(() => { globalThis.WebSocket = OriginalWebSocket })
  const child = new EventEmitter()
  Object.assign(child, { pid: null, exitCode: null, signalCode: null })
  child.kill = () => {
    child.exitCode = 0
    child.emit("exit", 0)
    return true
  }
  let profile = ""
  const spawnImpl = (_exe, args) => {
    profile = args[0].slice("--user-data-dir=".length)
    fs.writeFileSync(path.join(profile, "DevToolsActivePort"), "9222\n")
    return child
  }
  const controller = new AbortController()
  const login = chromiumLogin({
    browser: "fake-browser", url: "https://museai.im/chat", timeoutMs: 60_000,
    signal: controller.signal, spawnImpl, cdpTimeoutMs: 60_000,
    fetchDebug: async () => new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://fake" })),
    sleepImpl: async (_ms, signal) => { signal?.throwIfAborted() },
  })
  const rejection = assert.rejects(login, /取消/)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sockets.length, 1)
  controller.abort(new Error("用户取消"))
  await rejection
  assert.equal(child.exitCode, 0)
  assert.equal(fs.existsSync(profile), false)
})

test("refreshTokenOf 只认 museai.im 的 refresh_token", () => {
  const cookies = [
    { name: "refresh_token", value: "r1", domain: ".museai.im", httpOnly: true },
    { name: "refresh_token", value: "r2", domain: "evil-museai.im" },
    { name: "access_token", value: "a1", domain: ".museai.im" },
    { name: "refresh_token", value: "", domain: ".museai.im" },
  ]
  assert.equal(refreshTokenOf(cookies), "r1")
  assert.equal(refreshTokenOf([{ name: "refresh_token", value: "r2", domain: "evil-museai.im" }]), "")
  assert.equal(refreshTokenOf(null), "")
  assert.equal(refreshTokenOf([]), "")
})

test("登录启动参数关闭自动化特征，临时 profile 结束后删除", async () => {
  let args = []
  const child = new EventEmitter()
  Object.assign(child, { pid: null, exitCode: null, signalCode: null })
  child.kill = () => { child.exitCode = 0; child.emit("exit", 0); return true }
  const spawnImpl = (_exe, list) => {
    args = list
    queueMicrotask(() => child.emit("exit", 0))
    return child
  }
  await assert.rejects(
    chromiumLogin({
      browser: "fake-browser", url: "https://museai.im/chat", timeoutMs: 5000,
      spawnImpl,
    }),
    /登录窗口已在运行，请关闭后重试/,
  )
  const profile = args[0].slice("--user-data-dir=".length)
  assert.ok(profile.startsWith(os.tmpdir()), "profile 应建在系统临时目录")
  assert.ok(args.includes("--disable-blink-features=AutomationControlled"))
  assert.ok(args.includes("--no-first-run"))
  assert.ok(args.includes("--no-default-browser-check"))
  assert.ok(!args.some((arg) => arg.startsWith("--enable-automation")))
  assert.equal(fs.existsSync(profile), false)
})
