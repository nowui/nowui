import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type * as ts from "typescript/ast"
import { ApiError, location } from "./api/source.js"
import type { SourceSpan } from "./facts.js"
import { algorithm, deriveTheme } from "./theme.mjs"

function digest(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex")
}

// 消费工程只提供声明和数据。算法始终来自编译工具自身。
const source = digest(readFileSync(new URL("./theme.mjs", import.meta.url)))

export async function checkBrand(target: "web" | "app", sdk: ts.SourceFile,
  entry: SourceSpan, color?: ts.StringLiteral) {
  const span = color && location(color)
  const origin = span ?? entry
  const expected = JSON.stringify({ target, algorithm, source, types: digest(sdk.text) }) + "\n"
  const path = join(dirname(sdk.fileName), "theme.json")
  const mismatch = new ApiError(origin, "无法核实本端 SDK 的主题算法和声明", "请安装与编译工具同版的本端 SDK。")
  async function verify() {
    try {
      const [metadata, types] = await Promise.all([readFile(path, "utf8"), readFile(sdk.fileName, "utf8")])
      if (metadata === expected && types === sdk.text) return
    } catch { /* 文件缺失或不可读时也须停止交付。 */ }
    return mismatch.diagnostic
  }
  if (await verify()) throw mismatch
  try {
    const palette = color ? deriveTheme(color.text) : deriveTheme()
    const theme = { algorithm, source, brand: palette.brand,
      digest: digest(JSON.stringify(palette)), ...(span && { span }) }
    return { theme, verify }
  } catch (error) {
    if (error instanceof RangeError) throw new ApiError(origin, error.message, "请调整品牌色并重新核对所有交互状态。")
    if (error instanceof TypeError) throw new ApiError(origin, "品牌色须为 #RRGGBB 格式的实色")
    throw error
  }
}
