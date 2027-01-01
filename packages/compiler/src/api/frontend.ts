import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { API, Program } from "typescript/async"
import { TypeScriptSession } from "../session.js"
import { checkClient, clientEntry } from "../client.js"
import { readDiagnostics, type Diagnostic } from "../diagnostics.js"
import { lowerClient } from "../lower-client.js"
import { createProject, projectPaths } from "../project.js"
import { projectFiles } from "../symbols.js"
import { safeTypeDiagnostics } from "./diagnostic-context.js"
import { readApplication } from "./application.js"
import { ApiError, ConfigurationError } from "./source.js"
import { compilerVersion } from "./version.js"

type Kind = "source" | "configuration" | "tool"

async function report(kind: Kind, errors: Diagnostic[], root: string, program?: Program) {
  const diagnostics = await Promise.all(errors.slice(0, 32).map(async item => {
    if (!program || !item.span) return item
    const source = await program.getSourceFile(resolve(root, item.span.file))
    if (!source) return item
    const { line, character } = source.getLineAndCharacterOfPosition(item.span.start)
    return { ...item, point: { line: line + 1, column: character + 1 } }
  }))
  const omitted = errors.length - diagnostics.length
  process.exitCode = kind === "source" ? 1 : 2
  return { kind, diagnostics, truncated: omitted > 0, omitted }
}

async function readInput(tsconfig: string, file: string, includePalette: boolean) {
  let paths
  try {
    paths = projectPaths(tsconfig, file)
    for (const path of [paths.config, paths.entry]) {
      if (!(await stat(path)).isFile()) throw new Error()
    }
  } catch {
    throw new ConfigurationError("无法读取工程配置或相对入口文件。")
  }

  const { root, config, entry } = paths
  await using session = new TypeScriptSession(root)
  return await session.run(api => readProject(api, root, config, entry, includePalette))
}

async function readProject(api: API, root: string, config: string, entry: string, includePalette: boolean) {
  const { snapshot, id } = await createProject(api, config, entry)
  const project = snapshot.getProject(id)
  if (!project) throw new Error("入口工程未加载")
  const errors = (await readDiagnostics(root, project.program)).filter(item => item.severity === "error")
  if (errors.length) {
    const configuration = errors.some(item => !item.span || item.span.file.endsWith(".json"))
    const safe = await safeTypeDiagnostics(project, root, entry, errors)
    return await report(configuration ? "configuration" : "source", safe, root, project.program)
  }

  if (clientEntry(project, root, entry)) {
    const files = await projectFiles(root, project)
    const checked = await checkClient(api, "cli", project, root, entry, files)
    if (checked.client) {
      try {
        const input = await lowerClient(project, checked.client, files, checked.imageInput?.())
        const changed = await checked.verify()
        if (changed) return await report("source", [changed], root, project.program)
        // 保留同次前端的原字节。调色板只供目标生成，不参与原计划序列化。
        return includePalette ? { source: JSON.stringify(input), palette: checked.palette } : input
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        return await report("source", [error.diagnostic], root, project.program)
      }
    }
    const kind = checked.diagnostics[0].code === "NUI9002" ? "configuration" : "source"
    return await report(kind, checked.diagnostics, root, project.program)
  }
  try {
    return await readApplication(project, root, entry)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return await report("source", [error.diagnostic], root, project.program)
  }
}

// Rust 退出后已无结果接收方。关闭本进程也会关闭 TypeScript 子进程的输入管道。
process.stdin.once("end", () => process.exit(2))
process.stdin.resume()
try {
  const [, , expectedVersion, config, entry, mode] = process.argv
  if (expectedVersion !== compilerVersion) throw new Error("TypeScript 前端与 Rust 编译器版本不一致")
  if (!config || !entry) throw new ConfigurationError("需要 tsconfig 路径和相对入口")
  const input = await readInput(config, entry, mode === "--with-palette")
  process.stdout.write(JSON.stringify(input))
} catch (error) {
  const config = error instanceof ConfigurationError
  const failure = await report(config ? "configuration" : "tool", [{
    code: config ? "NUI9002" : "NUI9001", severity: "error", span: null,
    message: config ? error.message : "无法完成 TypeScript 前端检查。",
    suggestion: config ? "检查工程清单、配置文件和相对入口。" : "检查同版 Node、TypeScript 和编译器的安装及执行权限。",
  }], "")
  process.stdout.write(JSON.stringify(failure))
} finally {
  process.stdin.unref()
}
