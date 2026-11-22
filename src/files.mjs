// 小文件读取工具：读 JSON 失败（缺失 / 空文件 / 损坏）一律返回 null，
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
