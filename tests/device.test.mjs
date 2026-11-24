import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { loadDevice } from "../src/device.mjs"

test("损坏/含控制字符的设备 ID 会重新生成，且不保存主机名和用户名", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "musework-device-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, "musework-device.json")
  fs.writeFileSync(file, JSON.stringify({
    id: "abc\u0000def",
    name: "private-host",
    username: "private-user",
    created: 1,
  }))

  const device = loadDevice({ MAGPIE_CONFIG_DIR: dir })
  assert.match(device.id, /^[A-Za-z0-9._-]{1,128}$/u)
  assert.equal("name" in device, false)
  assert.equal("username" in device, false)

  const saved = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(Object.keys(saved).sort(), ["created", "id"])
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private-(host|user)/u)
})

test("已有合法设备 ID 也会清掉旧版残留的主机名/用户名", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "musework-device-legacy-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, "musework-device.json")
  fs.writeFileSync(file, JSON.stringify({
    id: "legacy-device",
    name: "old-host",
    username: "old-user",
    created: 42,
  }))
  assert.deepEqual(loadDevice({ MAGPIE_CONFIG_DIR: dir }), { id: "legacy-device", created: 42 })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { id: "legacy-device", created: 42 })
})
