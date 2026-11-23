import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  accountNameOf,
  jwtPayload,
  maskPhone,
  normalizeCredential,
  readLocalAccounts,
  successPayload,
  refreshAccess,
  tokenExpiresAt,
  userIdOf,
} from "../src/auth.mjs"
import { localAppHomes, localUserDirName } from "../src/device.mjs"

function jwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.signature`
}

const TOKEN = jwt({ user_id: "10000000001", exp: 1826223278, iat: 1794687278 })

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "musework-auth-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  return home
}

test("jwtPayload / userIdOf / tokenExpiresAt", () => {
  assert.equal(jwtPayload(TOKEN)?.user_id, "10000000001")
  assert.equal(userIdOf(TOKEN), "10000000001")
  assert.equal(userIdOf("not-a-jwt"), "")
  assert.equal(tokenExpiresAt(TOKEN), 1826223278 * 1000)
  assert.equal(tokenExpiresAt("bad"), 0)
})

test("localAppHomes 覆盖官方 .musa 与三个平台的 Electron 数据目录", () => {
  const home = "/home/alice"
  const linux = localAppHomes({ MAGPIE_MUSEWORK_USER_HOME: home, XDG_CONFIG_HOME: "/cfg" }, "linux")
  assert.deepEqual(linux, [path.join(home, ".musa"), path.join("/cfg", "MuseWork")])

  const mac = localAppHomes({ MAGPIE_MUSEWORK_USER_HOME: home }, "darwin")
  assert.equal(mac[1], path.join(home, "Library", "Application Support", "MuseWork"))

  const win = localAppHomes({ MAGPIE_MUSEWORK_USER_HOME: home, APPDATA: "C:\\Data", LOCALAPPDATA: "C:\\Local" }, "win32")
  assert.equal(win[0], path.join(home, ".musa"))
  assert.ok(win.includes(path.join("C:\\Data", "MuseWork")))
  assert.ok(win.includes(path.join("C:\\Local", "MuseWork")))
})

test("localUserDirName 用 sha256 前 32 位，稳定不变", () => {
  // 固定向量：sha256("musa-browser-v1\0" + uid) 的十六进制前 32 位。
  assert.equal(localUserDirName("10000000001"), "d350f2897c0198f104ddd64b014b4786")
})

test("normalizeCredential 客户端 token / 网页 localStorage 共用一套归一化", () => {
  const client = normalizeCredential({
    access_token: TOKEN,
    refresh_token: "r1",
    expires_at: 1826223278000,
    credential_session: { loggedIn: true },
  }, { source: "active", checkSession: true })
  assert.equal(client.access, TOKEN)
  assert.equal(client.refresh, "r1")
  assert.equal(client.expires, 1826223278000)
  assert.equal(normalizeCredential({ access_token: TOKEN, expires_at: 1826223278 }).expires, 1826223278000)
  assert.equal(client.accountId, "10000000001")
  assert.equal(client.source, "active")

  // 客户端登出标记只在 checkSession 时生效。
  const loggedOut = { access_token: TOKEN, credential_session: { loggedIn: false } }
  assert.equal(normalizeCredential(loggedOut, { source: "active", checkSession: true }), null)
  assert.ok(normalizeCredential(loggedOut, { source: "browser", requireJwt: true }))

  // 网页路径要求 JWT 形状；外部的 musa_uid 优先于 JWT 声明。
  assert.equal(normalizeCredential({ access_token: "no-dot" }, { requireJwt: true }), null)
  assert.equal(normalizeCredential({ access_token: "one.two" }, { requireJwt: true }), null)
  assert.equal(normalizeCredential({ access_token: "one.@@.three" }, { requireJwt: true }), null)
  const page = normalizeCredential(JSON.stringify({ access_token: TOKEN }), {
    source: "browser",
    accountId: "hint-uid",
    requireJwt: true,
  })
  assert.equal(page.uid, undefined)
  assert.equal(page.accountId, "hint-uid")
})

test("readLocalAccounts 读 active-account → users/<hash>/auth-token.json", (t) => {
  const home = tempHome(t)
  fs.writeFileSync(path.join(home, "active-account.json"), JSON.stringify({
    accountId: "10000000001",
    localScopeId: "10000000001",
    kind: "personal",
  }))
  const dir = path.join(home, "users", localUserDirName("10000000001"))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({
    access_token: TOKEN,
    refresh_token: "refresh-1",
    expires_at: 1826223278000,
    credential_session: { version: 1, loggedIn: true },
  }))

  const cred = readLocalAccounts({ MAGPIE_MUSEWORK_HOME: home })[0]
  assert.equal(cred.access, TOKEN)
  assert.equal(cred.refresh, "refresh-1")
  assert.equal(cred.accountId, "10000000001")
})

test("readLocalAccounts 忽略 loggedIn:false 的登出状态", (t) => {
  const home = tempHome(t)
  fs.writeFileSync(path.join(home, "active-account.json"), JSON.stringify({ accountId: "u", localScopeId: "u" }))
  const dir = path.join(home, "users", localUserDirName("u"))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({
    credential_session: { version: 1, loggedIn: false },
  }))
  assert.deepEqual(readLocalAccounts({ MAGPIE_MUSEWORK_HOME: home }), [])
})

test("readLocalAccounts 兼容根目录旧布局", (t) => {
  const home = tempHome(t)
  fs.writeFileSync(path.join(home, "auth-token.json"), JSON.stringify({
    access_token: TOKEN,
    refresh_token: "legacy",
  }))
  const cred = readLocalAccounts({ MAGPIE_MUSEWORK_HOME: home })[0]
  assert.equal(cred.access, TOKEN)
  assert.equal(cred.refresh, "legacy")
})

test("readLocalAccounts 返回全部账号，active 优先且不重复", (t) => {
  const home = tempHome(t)
  const other = jwt({ user_id: "10000000002", exp: 1826223278 })
  fs.writeFileSync(path.join(home, "active-account.json"), JSON.stringify({
    accountId: "10000000001",
    localScopeId: "10000000001",
    kind: "personal",
  }))
  const activeDir = path.join(home, "users", localUserDirName("10000000001"))
  const otherDir = path.join(home, "users", localUserDirName("10000000002"))
  fs.mkdirSync(activeDir, { recursive: true })
  fs.mkdirSync(otherDir, { recursive: true })
  const tokenFile = { credential_session: { version: 1, loggedIn: true } }
  fs.writeFileSync(path.join(activeDir, "auth-token.json"), JSON.stringify({ ...tokenFile, access_token: TOKEN, refresh_token: "r1" }))
  fs.writeFileSync(path.join(otherDir, "auth-token.json"), JSON.stringify({ ...tokenFile, access_token: other, refresh_token: "r2" }))

  const list = readLocalAccounts({ MAGPIE_MUSEWORK_HOME: home })
  assert.equal(list.length, 2)
  assert.equal(userIdOf(list[0].access), "10000000001") // active-account 优先
  assert.equal(userIdOf(list[1].access), "10000000002")
})

test("readLocalAccounts 按 accounts.json 导入多个账号并跳过已登出账号", (t) => {
  const home = tempHome(t)
  const ids = ["10000000001", "10000000002", "10000000003"]
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify({
    version: 1,
    accounts: [
      { accountId: ids[0], email: "a@example.com" },
      { accountId: ids[1], email: "b@example.com", signedOutAt: Date.now() },
      { accountId: ids[2], email: "c@example.com" },
    ],
  }))
  for (const id of ids) {
    const dir = path.join(home, "users", localUserDirName(id))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({
      access_token: jwt({ user_id: id, exp: Math.floor(Date.now() / 1000) + 3600 }),
      refresh_token: `refresh-${id}`,
      credential_session: { loggedIn: true },
    }))
  }
  const list = readLocalAccounts({ MAGPIE_MUSEWORK_HOME: home })
  assert.deepEqual(list.map((cred) => cred.accountId), [ids[0], ids[2]])
  assert.ok(list.every((cred) => cred.source === "account"))
})

test("accounts.json 用 localScopeId 定位；跨目录/旧布局的已登出账号都排除", (t) => {
  const home = tempHome(t)
  const portable = path.join(home, ".musa")
  const appData = path.join(home, "appdata")
  const keepId = "10000000001"
  const outId = "10000000002"
  fs.mkdirSync(portable, { recursive: true })
  fs.writeFileSync(path.join(portable, "accounts.json"), JSON.stringify({
    accounts: [
      { accountId: keepId, localScopeId: "scope-keep" },
      { accountId: outId, localScopeId: "scope-out", signedOutAt: Date.now() },
    ],
  }))
  fs.writeFileSync(path.join(portable, "active-account.json"), JSON.stringify({ localScopeId: "scope-out" }))
  for (const [root, scope, uid] of [
    [portable, "scope-keep", keepId],
    [path.join(appData, "MuseWork"), "scope-out", outId],
  ]) {
    const dir = path.join(root, "users", localUserDirName(scope))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({
      access_token: jwt({ user_id: uid, exp: Math.floor(Date.now() / 1000) + 3600 }),
      credential_session: { loggedIn: true },
    }))
  }
  fs.writeFileSync(path.join(portable, "auth-token.json"), JSON.stringify({
    access_token: jwt({ user_id: outId, exp: Math.floor(Date.now() / 1000) + 3600 }),
  }))

  const list = readLocalAccounts({
    MAGPIE_MUSEWORK_USER_HOME: home,
    APPDATA: appData,
    LOCALAPPDATA: "",
  }, "win32")
  assert.deepEqual(list.map((cred) => cred.accountId), [keepId])
})

test("readLocalAccounts 同时扫描 .musa 与平台数据目录", (t) => {
  const home = tempHome(t)
  const appData = path.join(home, "appdata")
  const portable = path.join(home, ".musa")
  const standard = path.join(appData, "MuseWork")
  for (const [root, uid] of [[portable, "10000000001"], [standard, "10000000002"]]) {
    const dir = path.join(root, "users", localUserDirName(uid))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({
      access_token: jwt({ user_id: uid, exp: Math.floor(Date.now() / 1000) + 3600 }),
      credential_session: { loggedIn: true },
    }))
  }
  const list = readLocalAccounts({
    MAGPIE_MUSEWORK_USER_HOME: home,
    APPDATA: appData,
    LOCALAPPDATA: "",
  }, "win32")
  assert.equal(list.length, 2)
  assert.equal(new Set(list.map((cred) => cred.accountId)).size, 2)
})

test("续期拒绝 cookie 分隔符，保留合法不透明 token", async () => {
  await assert.rejects(refreshAccess(async () => { throw new Error("不应发起请求") }, "bad; token", {}), /非法字符/)
  let cookie = ""
  await refreshAccess(async (_url, init) => {
    cookie = new Headers(init.headers).get("cookie")
    return new Response(JSON.stringify({ data: { access_token: TOKEN, expires_in: 3600 } }))
  }, '"valid-token"', {})
  assert.equal(cookie, "refresh_token=valid-token")
})

test("同后缀的无 uid token 不误删不同账号，数字 uid 可作为稳定身份", (t) => {
  const home = tempHome(t)
  const suffix = "same-suffix"
  for (const [uid, token] of [["a", `opaque-a-${suffix}`], ["b", `opaque-b-${suffix}`]]) {
    const dir = path.join(home, "users", localUserDirName(uid))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth-token.json"), JSON.stringify({ access_token: token }))
  }
  assert.equal(readLocalAccounts({ MAGPIE_MUSEWORK_HOME: home }).length, 2)
  assert.equal(userIdOf(jwt({ sub: 12345 })), "12345")
})

test("maskPhone / accountNameOf", () => {
  assert.equal(maskPhone("13812345678"), "138****5678")
  assert.equal(maskPhone("+86 138-1234-5678"), "138****5678")
  assert.equal(accountNameOf({ email: "a@b.com", nickname: "nick" }), "a@b.com")
  assert.equal(accountNameOf({ nickname: "nick" }), "nick")
  assert.equal(accountNameOf({ username: "13812345678" }), "138****5678")
  assert.equal(accountNameOf({}), "")
})

test("successPayload 把资料映射成 magpie 登录态", () => {
  const payload = successPayload(
    { id: "10000000001", email: "user@example.com", nickname: "user1" },
    { access: TOKEN, refresh: "r", expires: 1826223278000, source: "active" },
  )
  assert.equal(payload.type, "success")
  assert.equal(payload.access, TOKEN)
  assert.equal(payload.refresh, "r")
  assert.equal(payload.accountId, "user@example.com")
  assert.equal(payload.uid, "10000000001")
  assert.equal(payload.metadata.email, "user@example.com")
  assert.equal(payload.metadata.source, "active")
})
