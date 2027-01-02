import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile, realpath } from "node:fs/promises"
import { dirname, join, normalize } from "node:path"
import type * as ts from "typescript/ast"
import { ApiError, location } from "./api/source.js"
import type { SourceSpan } from "./facts.js"
import { algorithm, deriveTheme } from "./theme.mjs"

function digest(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex")
}

// 消费工程只提供声明和数据。算法始终来自编译工具自身。
const source = digest(readFileSync(new URL("./theme.mjs", import.meta.url)))

const fieldSlots = readFileSync(new URL("./field-slots.txt", import.meta.url))

export async function checkClientSdk(target: "web" | "app", sdk: ts.SourceFile,
  loaded: ReadonlyMap<string, ts.SourceFile>, links: ReadonlyMap<string, string>,
  entry: SourceSpan, color: ts.StringLiteral | undefined,
  extensions: ReadonlyMap<string, { at: ts.StringLiteral }>, version: string) {
  const span = color && location(color)
  const origin = span ?? entry
  const expected = JSON.stringify({ target, algorithm, source, types: digest(sdk.text) }) + "\n"
  const path = join(dirname(sdk.fileName), "theme.json")
  const mismatch = new ApiError(origin, "无法核实本端 SDK 的主题算法和声明", "请安装与编译工具同版的本端 SDK。")
  const layout = join(dirname(sdk.fileName), "field-slots.txt")
  const slots = new ApiError(entry, "无法核实本端 SDK 的表单插槽顺序", "请安装与编译工具同版的本端 SDK。")
  const controls = Array.from(extensions, ([part, { at }]) => ({
    part, file: "dist/" + part + ".d.ts",
    error: new ApiError(location(at), "无法核实本端 SDK 的 " + part + " 控件声明和 Core 依赖"),
  }))
  async function metadata() {
    try {
      if (await readFile(path, "utf8") !== expected) return mismatch
    } catch { return mismatch }
    try {
      if (!fieldSlots.equals(await readFile(layout))) return slots
    } catch { return slots }
    const first = controls[0]
    if (first) {
      try {
        const pkg = JSON.parse(await readFile(join(dirname(sdk.fileName), "../package.json"), "utf8"))
        const peer = pkg.peerDependencies?.["@nowui/core"]
        if (pkg.name !== "@nowui/" + target || pkg.version !== version || pkg.type !== "module" ||
          (peer !== version && peer !== "workspace:" + version) || pkg.peerDependenciesMeta?.["@nowui/core"]?.optional !== true)
          return first.error
        for (const { part, file, error } of controls) {
          if (JSON.stringify(pkg.exports?.["./" + part]) !== JSON.stringify({ types: "./" + file })) return error
        }
      } catch { return first.error }
    }
  }
  const failure = await metadata()
  if (failure) throw failure
  async function verify() {
    const changed = await metadata()
    if (changed) return changed.diagnostic
    // 同一个物理声明可能由多个工作区包链接。逐条核实解析结果，每份声明只对照一次。
    try {
      for (const [original, resolved] of links) {
        if (await realpath(original) !== normalize(resolved)) return mismatch.diagnostic
      }
    } catch { return mismatch.diagnostic }
    for (const [name, file] of loaded) {
      const error = controls.find(control => control.file === name)?.error ?? mismatch
      try {
        if (await realpath(file.fileName) !== normalize(file.fileName) ||
          !Buffer.from(file.text).equals(await readFile(file.fileName))) return error.diagnostic
      } catch { return error.diagnostic }
    }
  }
  try {
    const palette = color ? deriveTheme(color.text) : deriveTheme()
    const encoded = JSON.stringify(palette)
    const theme = { algorithm, source, brand: palette.brand,
      digest: digest(encoded), ...(span && { span }) }
    return { theme, palette: encoded, verify }
  } catch (error) {
    if (error instanceof RangeError) throw new ApiError(origin, error.message, "请调整品牌色并重新核对所有交互状态。")
    if (error instanceof TypeError) throw new ApiError(origin, "品牌色须为 #RRGGBB 格式的实色")
    throw error
  }
}
