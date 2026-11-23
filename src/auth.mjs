// 登录 / 续期 / 本机客户端导入。
//
// 两条登录路径：
//   ① 浏览器登录：打开 museai.im，从 CDP 读 refresh_token / localStorage（src/browser.mjs）
//   ② 从本机 MuseWork 客户端导入：读用户目录 .musa 下的全部账号（零输入）
//
// 续期：POST /api/v1/auth/tokens/refresh，Cookie: refresh_token=…
// 上游会换发 access_token（旧的立即失效），refresh_token 不轮转。

import fs from "node:fs"
import path from "node:path"

import { BASE, PATHS } from "./constants.mjs"
import { httpError, upstreamError } from "./errors.mjs"
import { readJsonFile } from "./files.mjs"
import { authHeaders, cookieValue, jsonHeaders, requestJson, unwrap } from "./http.mjs"
import { localAppHomes, localUserDirName } from "./device.mjs"

/** 解 JWT 的 payload（不验签，只读声明）。 */
export function jwtPayload(token) {
  const text = String(token ?? "").trim()
  const part = text.split(".")[1]
  if (!part) return null
  try {
    const json = Buffer.from(part, "base64url").toString("utf8")
    const value = JSON.parse(json)
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

export function userIdOf(token) {
  const payload = jwtPayload(token)
  for (const key of ["user_id", "sub", "uid"]) {
    const value = payload?.[key]
    if (typeof value === "string" && value.trim()) return value.trim()
    if (typeof value === "number" && Number.isFinite(value)) return String(value)
  }
  return ""
}

export function tokenExpiresAt(token) {
  const exp = Number(jwtPayload(token)?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

/**
 * 凭据归一化：客户端 auth-token.json 与网页 localStorage.musa_auth 共用。
 *
 * @param {unknown} value 对象或 JSON 字符串
 * @param {object} [options]
 * @param {string} [options.source] 来源标记（active / account / legacy / users / browser）
 * @param {string} [options.accountId] 外部已知 uid（如 localStorage.musa_uid），优先于 JWT 声明
 * @param {boolean} [options.requireJwt] true：access 必须是 JWT 形状（网页 localStorage 用）
 * @param {boolean} [options.checkSession] true：客户端 token 文件检查 credential_session.loggedIn
 */
export function normalizeCredential(value, {
  source = "",
  accountId = "",
  requireJwt = false,
  checkSession = false,
} = {}) {
  let parsed = value
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed) } catch { return null }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const access = typeof parsed.access_token === "string" ? parsed.access_token.trim() : ""
  if (!access) return null
  if (requireJwt && (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(access) || !jwtPayload(access))) return null
  const session = parsed.credential_session
  if (checkSession && session && typeof session === "object" && session.loggedIn === false) return null
  const expiresAt = Number(parsed.expires_at)
  const expires = Number.isFinite(expiresAt) && expiresAt > 0
    ? (expiresAt < 1e12 ? expiresAt * 1000 : expiresAt)
    : tokenExpiresAt(access)
  return {
    access,
    refresh: typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : "",
    expires,
    accountId: String(accountId || "").trim() || userIdOf(access),
    source,
  }
}

/**
 * 读取本机 MuseWork 客户端的**全部**登录态：active-account → accounts.json
 * → 旧布局 → users/*。支持 Windows / macOS / Linux 的用户目录与 Electron 数据目录。
 */
export function readLocalAccounts(env = process.env, platformName = process.platform) {
  const out = []
  const seen = new Set()
  // 同一个 auth-token.json 可能既在 active 路径又被 users/* 扫到：只读一次。
  const files = new Map()
  const readFileOnce = (file) => {
    if (!files.has(file)) files.set(file, readJsonFile(file))
    return files.get(file)
  }
  const push = (cred) => {
    if (!cred) return
    const key = cred.accountId || cred.access
    if (seen.has(key)) return
    seen.add(key)
    out.push(cred)
  }
  const credOf = (file, source) => normalizeCredential(readFileOnce(file), { source, checkSession: true })
  const tokenFileOf = (home, scope) => path.join(home, "users", localUserDirName(scope), "auth-token.json")
  const itemScopeOf = (item) => String(item?.localScopeId || item?.accountId || "").trim()

  const homes = localAppHomes(env, platformName)
  const homeAccounts = new Map()
  // 已登出账号按全部 home 的并集排除，避免 A 目录标记登出、B 目录旧 token 又被导入。
  const signedOutDirs = new Set()
  const signedOutIds = new Set()
  for (const home of homes) {
    const accounts = readJsonFile(path.join(home, "accounts.json"))?.accounts
    const list = Array.isArray(accounts) ? accounts : []
    homeAccounts.set(home, list)
    for (const item of list) {
      const accountId = typeof item?.accountId === "string" ? item.accountId.trim() : ""
      const scope = itemScopeOf(item)
      if (!accountId || !scope) continue
      if (item.signedOutAt) {
        signedOutDirs.add(localUserDirName(scope))
        signedOutIds.add(accountId)
      }
    }
  }

  for (const home of homes) {
    const active = readJsonFile(path.join(home, "active-account.json"))
    const scope = String(active?.localScopeId || active?.accountId || "").trim()
    if (scope && !signedOutDirs.has(localUserDirName(scope))) {
      push(credOf(tokenFileOf(home, scope), "active"))
    }

    for (const item of homeAccounts.get(home) || []) {
      const accountId = typeof item?.accountId === "string" ? item.accountId.trim() : ""
      const scope = itemScopeOf(item)
      if (!accountId || !scope || item.signedOutAt) continue
      push(credOf(tokenFileOf(home, scope), "account"))
    }

    const legacy = credOf(path.join(home, "auth-token.json"), "legacy")
    if (legacy && !signedOutIds.has(legacy.accountId)
        && !signedOutDirs.has(localUserDirName(legacy.accountId))) {
      push(legacy)
    }

    // 其余账号：users/* 按 auth-token.json 的 mtime 从新到旧。
    try {
      const usersDir = path.join(home, "users")
      const names = fs.readdirSync(usersDir).filter((name) => /^[a-f0-9]{32}$/.test(name))
      const ranked = names.map((name) => {
        const file = path.join(usersDir, name, "auth-token.json")
        let mtime = 0
        try { mtime = fs.statSync(file).mtimeMs } catch {}
        return { name, file, mtime }
      }).sort((a, b) => b.mtime - a.mtime)
      for (const { name, file } of ranked) {
        if (!signedOutDirs.has(name)) push(credOf(file, "users"))
      }
    } catch {
      // 没有客户端数据目录：走浏览器登录
    }
  }
  return out
}

/** 当前账号资料：GET /api/v1/users/self */
export async function fetchSelf(fetchImpl, token, device, { signal } = {}) {
  const { response, body } = await requestJson(fetchImpl, `${BASE}${PATHS.self}`, {
    method: "GET",
    headers: authHeaders(token, device),
    signal,
  })
  if (!response.ok) throw httpError(response.status, body)
  const data = unwrap(body)
  if (!data || typeof data.id !== "string" || !data.id.trim()) {
    throw upstreamError("MuseWork 用户资料缺少 id（响应形状变了）", 502, { internal: true })
  }
  return data
}

/** 续期：POST /api/v1/auth/tokens/refresh */
export async function refreshAccess(fetchImpl, refreshToken, device, { signal } = {}) {
  const token = String(refreshToken ?? "").trim().replace(/^"|"$/gu, "")
  if (!token) throw upstreamError("没有 refresh_token，无法续期", 401, { code: "session_expired" })
  if (!/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u.test(token)) {
    throw upstreamError("refresh_token 含有非法字符，请重新登录", 401, { code: "session_expired" })
  }

  const { response, body } = await requestJson(fetchImpl, `${BASE}${PATHS.refresh}`, {
    method: "POST",
    headers: {
      ...jsonHeaders("", device),
      Cookie: `refresh_token=${token}`,
    },
    signal,
  })
  if (response.status === 401) {
    throw upstreamError("MuseWork refresh_token 已失效，请重新登录", 401, { code: "session_expired" })
  }
  if (!response.ok) throw httpError(response.status, body)

  const data = unwrap(body)
  const access = typeof data?.access_token === "string" ? data.access_token.trim() : ""
  const expiresIn = Number(data?.expires_in)
  if (!access || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw upstreamError("MuseWork 续期响应缺少 access_token / expires_in（响应形状变了）", 502, { internal: true })
  }
  return {
    access,
    // refresh_token 不轮转；万一服务端给了新的，优先用新的。
    refresh: cookieValue(response.headers, "refresh_token") || token,
    expires: Date.now() + expiresIn * 1000,
    accountId: userIdOf(access),
  }
}

/** 手机号打码：138****8000（认 0086 / +86 前缀，已打码的值保持原样）。 */
export function maskPhone(value) {
  let digits = String(value ?? "").trim().replace(/\D/gu, "")
  if (!digits) return ""
  if (digits.startsWith("0086")) digits = digits.slice(4)
  else if (digits.startsWith("86") && digits.length === 13) digits = digits.slice(2)
  if (digits.length < 7) return String(value ?? "").trim()
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

/** 卡片显示名：邮箱 > 昵称 > 用户名；纯手机号打码。 */
export function accountNameOf(profile) {
  const email = typeof profile?.email === "string" ? profile.email.trim() : ""
  if (email) return email
  const nickname = typeof profile?.nickname === "string" ? profile.nickname.trim() : ""
  if (nickname) return nickname
  const username = typeof profile?.username === "string" ? profile.username.trim() : ""
  return /^\+?\d[\d\s-]{5,}$/u.test(username) ? maskPhone(username) : username
}

/** 登录成功 → magpie 的 {type:"success", …}。 */
export function successPayload(profile, cred) {
  const name = accountNameOf(profile)
  const uid = profile?.id || userIdOf(cred.access) || ""
  return {
    type: "success",
    access: cred.access,
    refresh: cred.refresh || "",
    expires: cred.expires || tokenExpiresAt(cred.access) || 0,
    ...(name ? { accountId: name } : {}),
    ...(uid ? { uid } : {}),
    metadata: {
      ...(profile?.email ? { email: profile.email } : {}),
      ...(profile?.nickname ? { name: profile.nickname } : {}),
      ...(profile?.id ? { userId: profile.id } : {}),
      ...(cred.source ? { source: cred.source } : {}),
    },
  }
}
