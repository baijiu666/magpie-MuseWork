import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash, randomBytes } from "node:crypto"

import { LOCAL_APP_DIR, LOCAL_SCOPE_PREFIX } from "./constants.mjs"
import { readJsonFile } from "./files.mjs"

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"

function magpieConfigDir(env = process.env) {
  return env.MAGPIE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "magpie")
}

export function localAppHomes(env = process.env, platformName = process.platform) {
  const override = env.MAGPIE_MUSEWORK_HOME?.trim()
  if (override) return [override]
  const home = env.MAGPIE_MUSEWORK_USER_HOME?.trim() || os.homedir()
  const homes = [path.join(home, LOCAL_APP_DIR)]
  if (platformName === "win32") {
    for (const root of [env.APPDATA, env.LOCALAPPDATA]) {
      if (root?.trim()) homes.push(path.join(root.trim(), "MuseWork"))
    }
  } else if (platformName === "darwin") {
    homes.push(path.join(home, "Library", "Application Support", "MuseWork"))
  } else {
    homes.push(path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "MuseWork"))
  }
  return [...new Set(homes)]
}

export function localUserDirName(uid) {
  const text = String(uid ?? "").trim()
  if (!text) return ""
  return createHash("sha256").update(`${LOCAL_SCOPE_PREFIX}${text}`).digest("hex").slice(0, 32)
}

function randomId(length = 12) {
  const bytes = randomBytes(length * 2)
  let out = ""
  for (let byteIndex = 0; byteIndex < bytes.length && out.length < length; byteIndex += 1) {
    out += ALPHABET[bytes[byteIndex] % ALPHABET.length]
  }
  return out
}

export function loadDevice(env = process.env) {
  const dir = magpieConfigDir(env)
  const file = path.join(dir, "musework-device.json")
  const existing = readJsonFile(file)
  const id = typeof existing?.id === "string" ? existing.id.trim() : ""
  if (/^[A-Za-z0-9._-]{1,128}$/u.test(id)) {
    const device = { id, created: existing?.created ?? 0 }
    if ("name" in existing || "username" in existing) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, `${JSON.stringify(device, null, 2)}\n`, { mode: 0o600 })
        fs.chmodSync(file, 0o600)
      } catch {}
    }
    return device
  }

  const device = {
    id: randomId(12),
    created: Date.now(),
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(device, null, 2)}\n`, { mode: 0o600 })
    fs.chmodSync(file, 0o600)
  } catch {
  }
  return device
}
