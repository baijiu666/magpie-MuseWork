import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { sleep } from "./async.mjs"
import { normalizeCredential, refreshAccess } from "./auth.mjs"

const findBrowserCache = new Map()

const WIN_REGISTRY_BROWSERS = [
  "chrome.exe",
  "msedge.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "360se.exe",
  "QQBrowser.exe",
  "brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "SogouExplorer.exe",
  "2345Explorer.exe",
  "liebao.exe",
  "Maxthon.exe",
  "UCBrowser.exe",
  "Quark.exe",
  "browser.exe",
  "whale.exe",
  "Arc.exe",
]

function which(name, env = process.env, platformName = process.platform) {
  const path = String(env.PATH || "")
  const sep = platformName === "win32" ? ";" : ":"
  for (const dir of path.split(sep)) {
    if (!dir) continue
    const file = join(dir, name)
    if (existsSync(file)) return file
  }
  return ""
}

function registryAppPath(exe) {
  const roots = ["HKCU", "HKLM"]
  const tails = [
    `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
  ]
  const reg = join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe")
  for (const root of roots) {
    for (const tail of tails) {
      try {
        const out = execFileSync(reg, ["query", `${root}\\${tail}`, "/ve"], {
          encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
        })
        const match = /REG_SZ\s+(.+?)\s*$/m.exec(out)
        const file = match?.[1]?.trim().replace(/^"|"$/g, "")
        if (file && existsSync(file)) return file
      } catch {}
    }
  }
  return ""
}

function winBrowserPaths(env) {
  const local = env.LOCALAPPDATA || ""
  const roaming = env.APPDATA || ""
  const programFiles = env.PROGRAMFILES || "C:\\Program Files"
  const programFilesX86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
  const under = (root, parts) => (root ? join(root, ...parts) : "")
  return [
    under(programFiles, ["Google", "Chrome", "Application", "chrome.exe"]),
    under(programFilesX86, ["Google", "Chrome", "Application", "chrome.exe"]),
    under(local, ["Google", "Chrome", "Application", "chrome.exe"]),
    under(local, ["Google", "Chrome SxS", "Application", "chrome.exe"]),
    under(local, ["Chromium", "Application", "chrome.exe"]),
    under(programFiles, ["Chromium", "Application", "chrome.exe"]),
    under(programFilesX86, ["Chromium", "Application", "chrome.exe"]),
    under(programFiles, ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]),
    under(local, ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]),
    under(local, ["Vivaldi", "Application", "vivaldi.exe"]),
    under(local, ["Programs", "Opera", "opera.exe"]),
    under(local, ["360ChromeX", "Chrome", "Application", "360ChromeX.exe"]),
    under(local, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    under(programFiles, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    under(roaming, ["secoresdk", "360se6", "Application", "360se.exe"]),
    under(local, ["360se", "Application", "360se.exe"]),
    under(local, ["Tencent", "QQBrowser", "Application", "QQBrowser.exe"]),
    under(programFiles, ["Tencent", "QQBrowser", "QQBrowser.exe"]),
    under(local, ["SogouExplorer", "SogouExplorer.exe"]),
    under(local, ["2345Explorer", "2345Explorer.exe"]),
    under(local, ["liebao", "liebao.exe"]),
    under(local, ["UCBrowser", "Application", "UCBrowser.exe"]),
    under(local, ["Quark", "Quark.exe"]),
    under(local, ["Yandex", "YandexBrowser", "Application", "browser.exe"]),
    under(local, ["Naver", "Naver Whale", "Application", "whale.exe"]),
    under(local, ["Arc", "Arc.exe"]),
    under(programFilesX86, ["Microsoft", "Edge", "Application", "msedge.exe"]),
    under(programFiles, ["Microsoft", "Edge", "Application", "msedge.exe"]),
    under(local, ["Microsoft", "Edge", "Application", "msedge.exe"]),
  ].filter(Boolean)
}

export function browserCandidates(platformName = process.platform, env = process.env) {
  const candidates = []
  const override = String(env.MAGPIE_MUSEWORK_BROWSER || "").trim()
  if (override) candidates.push(override)
  if (platformName === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
      "/Applications/Opera.app/Contents/MacOS/Opera",
      "/Applications/Yandex.app/Contents/MacOS/Yandex",
      "/Applications/Whale.app/Contents/MacOS/Whale",
      "/Applications/Arc.app/Contents/MacOS/Arc",
    )
  } else if (platformName === "win32") {
    candidates.push(...winBrowserPaths(env))
  } else {
    candidates.push(
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-beta",
      "/opt/google/chrome/chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/brave-browser",
      "/usr/bin/vivaldi",
      "/usr/bin/vivaldi-stable",
      "/usr/bin/opera",
      "/usr/bin/yandex-browser",
    )
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser", "vivaldi", "opera", "yandex-browser"]) {
      const found = which(name, env, platformName)
      if (found) candidates.push(found)
    }
  }
  return [...new Set(candidates)]
}

export function findBrowser(
  platformName = process.platform,
  env = process.env,
  lookup = registryAppPath,
  exists = existsSync,
) {
  const cacheable = lookup === registryAppPath && exists === existsSync
  const cacheKey = JSON.stringify([
    platformName,
    env.MAGPIE_MUSEWORK_BROWSER || "",
    env.PATH || "",
    env.LOCALAPPDATA || "",
    env.APPDATA || "",
    env.PROGRAMFILES || "",
    env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "",
  ])
  if (cacheable && findBrowserCache.has(cacheKey)) {
    const cached = findBrowserCache.get(cacheKey)
    if (cached && exists(cached)) return cached
    findBrowserCache.delete(cacheKey)
  }

  const plain = browserCandidates(platformName, env)
  let result = plain.find((file) => exists(file)) || ""
  if (!result && platformName === "win32") {
    for (const exe of WIN_REGISTRY_BROWSERS) {
      const found = lookup(exe)
      if (found) {
        result = found
        break
      }
    }
  }
  if (cacheable && result) {
    if (findBrowserCache.size >= 16) findBrowserCache.delete(findBrowserCache.keys().next().value)
    findBrowserCache.set(cacheKey, result)
  }
  return result
}

export function parseMusaAuth(raw, uidHint = "") {
  const cred = normalizeCredential(raw, {
    source: "browser",
    accountId: uidHint,
    requireJwt: true,
  })
  if (!cred) return null
  return { ...cred, uid: cred.accountId }
}

async function waitForFile(file, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) return true
    await sleep(200, signal)
  }
  return false
}

function waitChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let forceTimer = null
    const done = () => {
      clearTimeout(timer)
      clearTimeout(forceTimer)
      resolve()
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch { done(); return }
      forceTimer = setTimeout(done, 5_000)
      child.once("exit", () => {
        clearTimeout(forceTimer)
        done()
      })
    }, timeoutMs)
    child.once("exit", done)
  })
}

async function removeProfile(dir) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 3) {
        console.warn(`[magpie-musework] 临时浏览器 profile 清理失败：${error.message}`)
        return
      }
      await sleep(600 * (attempt + 1))
    }
  }
}

function cdpConnect(url, signal, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new Error("当前运行时不支持浏览器自动登录（需要 Node 22+ 的 WebSocket）"))
      return
    }
    const socket = new WebSocket(url)
    const pending = new Map()
    let next = 1
    let opened = false
    let closed = false
    const connectTimer = setTimeout(() => {
      try { socket.close() } catch {}
      fail(new Error("连接浏览器调试端口超时"))
    }, timeoutMs)
    const fail = (message) => {
      if (closed) return
      closed = true
      clearTimeout(connectTimer)
      signal?.removeEventListener?.("abort", onAbort)
      const error = message instanceof Error ? message : new Error(message)
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer)
        waiter.rej(error)
      }
      pending.clear()
      if (!opened) {
        opened = true
        reject(error)
      }
    }
    const onAbort = () => {
      try { socket.close() } catch {}
      fail(signal.reason || new Error("浏览器登录已取消"))
    }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    socket.onopen = () => {
      if (closed) return
      opened = true
      clearTimeout(connectTimer)
      resolve({
        send(method, params) {
          if (closed) return Promise.reject(new Error("浏览器调试连接已关闭"))
          const id = next++
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id)
              rej(new Error(`浏览器调试命令超时：${method}`))
            }, timeoutMs)
            pending.set(id, { res, rej, timer })
            try {
              socket.send(JSON.stringify({ id, method, params: params ?? {} }))
            } catch (error) {
              clearTimeout(timer)
              pending.delete(id)
              rej(error)
            }
          })
        },
        close() {
          try { socket.close() } catch {}
          fail("浏览器调试连接已关闭")
        },
      })
    }
    socket.onmessage = (event) => {
      let message
      try { message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) } catch { return }
      const waiter = message?.id ? pending.get(message.id) : null
      if (!waiter) return
      clearTimeout(waiter.timer)
      pending.delete(message.id)
      if (message.error) waiter.rej(new Error(message.error.message || "CDP 错误"))
      else waiter.res(message.result)
    }
    socket.onerror = () => fail("连不上浏览器的调试端口")
    socket.onclose = () => fail("浏览器调试连接已关闭")
  })
}

async function browserClient(port, signal, timeoutMs = 5000, fetchDebug = fetch) {
  const response = await fetchDebug(`http://127.0.0.1:${port}/json/version`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) return null
  const info = await response.json()
  if (!info?.webSocketDebuggerUrl) return null
  return cdpConnect(info.webSocketDebuggerUrl, signal, timeoutMs)
}

async function pageClient(port, signal, timeoutMs = 5000, pageUrl = "", fetchDebug = fetch) {
  const response = await fetchDebug(`http://127.0.0.1:${port}/json/list`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) return null
  const targets = await response.json()
  const pages = Array.isArray(targets) ? targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl) : []
  const page = pages.find((target) => target.url === pageUrl) || pages.find((target) => {
    try {
      const url = new URL(target.url)
      return url.protocol === "https:" && (url.hostname === "museai.im" || url.hostname.endsWith(".museai.im"))
    } catch { return false }
  })
  if (!page) return null
  return cdpConnect(page.webSocketDebuggerUrl, signal, timeoutMs)
}

export function refreshTokenOf(cookies) {
  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    if (String(cookie?.name || "") !== "refresh_token") continue
    const domain = String(cookie?.domain || "").replace(/^\./u, "").toLowerCase()
    const value = String(cookie?.value || "").trim()
    if (value && (domain === "museai.im" || domain.endsWith(".museai.im"))) return value
  }
  return ""
}

export function mergePageRefresh(cred, cookies) {
  const token = refreshTokenOf(cookies)
  if (cred && token) cred.refresh = token
  return cred
}

async function readLoginState(port, { fetchImpl = fetch, device, signal, cdpTimeoutMs, pageUrl, fetchDebug = fetch } = {}) {
  let browser = null
  try {
    browser = await browserClient(port, signal, cdpTimeoutMs, fetchDebug)
    if (browser) {
      const result = await browser.send("Storage.getCookies", {})
      const token = refreshTokenOf(result?.cookies)
      if (token) {
        try {
          const renewed = await refreshAccess(fetchImpl, token, device, { signal })
          return { ...renewed, uid: renewed.accountId || "", source: "browser" }
        } catch (error) {
          if (signal?.aborted) throw error
        }
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error
  } finally {
    browser?.close()
  }

  let client = null
  try {
    client = await pageClient(port, signal, cdpTimeoutMs, pageUrl, fetchDebug)
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
  if (!client) return null
  try {
    const evaluated = await client.send("Runtime.evaluate", {
      expression: "JSON.stringify({auth: localStorage.getItem('musa_auth'), uid: localStorage.getItem('musa_uid') || ''})",
      returnByValue: true,
      awaitPromise: false,
    })
    if (evaluated?.exceptionDetails) return null
    const raw = evaluated?.result?.value
    if (typeof raw !== "string" || !raw) return null
    let parsed = null
    try { parsed = JSON.parse(raw) } catch { return null }
    const cred = parseMusaAuth(parsed?.auth, parsed?.uid)
    if (!cred) return null
    try {
      await client.send("Network.enable")
      const cookies = await client.send("Network.getAllCookies")
      mergePageRefresh(cred, cookies?.cookies)
    } catch {}
    return cred
  } finally {
    client.close()
  }
}

export async function chromiumLogin({
  browser, url, timeoutMs = 5 * 60 * 1000, signal, fetchImpl = fetch, device,
  spawnImpl = spawn, sleepImpl = sleep, cdpTimeoutMs = 5000, fetchDebug = fetch,
} = {}) {
  const exe = browser || findBrowser()
  if (!exe) throw new Error("没有找到 Chromium 内核浏览器（Chrome / Edge / 360极速 / QQ 等）")
  const profile = mkdtempSync(join(tmpdir(), "magpie-musework-"))
  const child = spawnImpl(exe, [
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    "--disable-blink-features=AutomationControlled",
    url,
  ], { stdio: "ignore" })
  let spawnError = null
  let done = false
  let portReady = false
  const childController = new AbortController()
  const failStartup = (error) => {
    spawnError ||= error instanceof Error ? error : new Error("浏览器未能启动")
    childController.abort(spawnError)
  }
  child.once("error", failStartup)
  child.once("exit", (code, signal) => {
    if (done) return
    if (!portReady) {
      failStartup(new Error("登录窗口已在运行，请关闭后重试"))
      return
    }
    failStartup(new Error(code === 0
      ? "浏览器已关闭，登录未完成"
      : `浏览器已关闭（退出码 ${code ?? signal ?? "unknown"}），登录未完成`))
  })
  const timeout = AbortSignal.timeout(timeoutMs + 20_000)
  const deadlineSignal = AbortSignal.any([signal, timeout, childController.signal].filter(Boolean))
  const failIfAborted = () => {
    if (spawnError) throw spawnError
    if (timeout.aborted) throw new Error(`等待登录超时（${Math.max(1, Math.round(timeoutMs / 60_000))} 分钟）`)
    deadlineSignal.throwIfAborted()
  }
  try {
    const portFile = join(profile, "DevToolsActivePort")
    if (!(await waitForFile(portFile, 15_000, deadlineSignal))) {
      throw spawnError || new Error("浏览器没有打开调试端口")
    }
    const port = Number(readFileSync(portFile, "utf8").split(/\r?\n/)[0])
    if (!Number.isFinite(port) || port <= 0) throw new Error("浏览器调试端口无效")
    portReady = true

    await sleepImpl(2000, deadlineSignal)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      failIfAborted()
      let cred = null
      try { cred = await readLoginState(port, { fetchImpl, device, signal: deadlineSignal, cdpTimeoutMs, pageUrl: url, fetchDebug }) } catch (error) {
        if (deadlineSignal.aborted) failIfAborted()
      }
      if (cred) {
        done = true
        return cred
      }
      await sleepImpl(2000, deadlineSignal)
    }
    throw new Error(`等待登录超时（${Math.max(1, Math.round(timeoutMs / 60_000))} 分钟）`)
  } finally {
    if (process.platform === "win32" && child.pid && child.exitCode === null && child.signalCode === null) {
      const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe")
      try { execFileSync(taskkill, ["/pid", String(child.pid), "/t", "/f"], { timeout: 5000, windowsHide: true, stdio: "ignore" }) } catch {}
    }
    try { child.kill("SIGTERM") } catch {}
    await waitChildExit(child, 5_000)
    await removeProfile(profile)
  }
}
