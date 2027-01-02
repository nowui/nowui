import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { lstat, readFile, realpath } from "node:fs/promises"
import { findPackageJSON } from "node:module"
import { dirname, join } from "node:path"
import type * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { apiPackage, corePackage, corePeer } from "./consumer.js"

export interface CoreSelection {
  at: ts.StringLiteral
  file: string
  dependency: string
  sources: Set<string>
  peerVersion?: string
}

// 仅在应用直引 Core 或选用依赖 Core 的控件时加载同版源码派生的依据。
const bytes = readFileSync(new URL("./core.json", import.meta.url))
const built = JSON.parse(bytes.toString("utf8"))
const files = Object.entries(built.files as Record<string, string>)
const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")
export const coreDigest = digest(bytes)

export function controlPeer(project: Project, part: string, control: ts.SourceFile, at: ts.StringLiteral) {
  check(digest(control.text) === built.controls[part], at, "请安装与编译工具同版的 " + part + " 控件声明")
  return corePeer(project, control)
}

// 按真实引用目录核对 Node 选用的包。TS 会合并同版符号，但另一份 JS 的私有字段身份并不相同。
async function samePackage(name: string, sources: Iterable<string>, directory: string, root?: string) {
  const seen = new Set<string>()
  const paths = new Set<string>()
  if (root) paths.add(join(root, "node_modules", name))
  for (const source of sources) {
    const base = dirname(source)
    if (seen.has(base)) continue
    seen.add(base)
    const manifest = findPackageJSON(name, source)
    if (!manifest) return false
    paths.add(dirname(manifest))
  }
  for (const path of paths) if (await realpath(path) !== directory) return false
  return true
}

export async function checkCore(project: Project, root: string, core: CoreSelection,
  api: ts.SourceFile | undefined, apiImports: readonly ts.StringLiteral[]) {
  const failure = new ApiError(location(core.at), "无法核实应用直接依赖的 Core 声明及实现",
    "请从同版 Core 的公开根入口导入，并核对安装文件。")
  const directory = dirname(dirname(core.file))
  const peer = api && await corePeer(project, api)
  if (api && (peer !== undefined || core.peerVersion !== undefined)) {
    if (peer !== core.file || core.peerVersion !== built.version)
      throw new ApiError(location(apiImports[0]!), "应用和 API 必须使用同一份 Core",
        "请核对实际安装的 Core 和 API 的同伴依赖。", [failure.diagnostic])
    core.sources.add(api.fileName)
  }
  // 比对检查器实际使用的文字。磁盘恢复成原件也不能使旧快照冒充本次声明。
  for (const [name, expected] of files) {
    if (!name.endsWith(".d.ts")) continue
    const declaration = await project.program.getSourceFile(join(directory, name))
    if (!declaration?.isDeclarationFile || digest(declaration.text) !== expected) throw failure
  }
  const apiSources = apiImports.map(at => at.getSourceFile().fileName)
  async function verify(initial = false) {
    try {
      // 选入 API 时，其安装检查已核应用依赖与两个清单的原件，交付前会再次对照。
      if (!initial && !api) {
        const app = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
        if (app.dependencies?.[corePackage] !== core.dependency) return failure.diagnostic
      }
      if (api && peer && !await samePackage(apiPackage, apiSources, dirname(api.fileName))) return failure.diagnostic
      if (!await samePackage(corePackage, core.sources, directory, root)) return failure.diagnostic
      const path = join(directory, "package.json")
      if (!(await lstat(path)).isFile() || !(await lstat(join(directory, "dist"))).isDirectory()) return failure.diagnostic
      const manifest = JSON.parse(await readFile(path, "utf8"))
      // 条件导出按先后匹配，不把键相同但顺序不同的条件视作同一版本。
      if (manifest.name !== built.name || manifest.version !== built.version || manifest.type !== built.type ||
        JSON.stringify(manifest.exports) !== JSON.stringify(built.exports)) return failure.diagnostic
      for (const [name, expected] of files) {
        if (initial && name.endsWith(".d.ts")) continue
        const file = join(directory, name)
        const stat = await lstat(file)
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024 || digest(await readFile(file)) !== expected) return failure.diagnostic
      }
    } catch { return failure.diagnostic }
  }
  if (await verify(true)) throw failure
  return verify
}
