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
