import { execFile } from "node:child_process"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Project } from "typescript/async"
import type { Diagnostic } from "../diagnostics.js"
import { readApplication } from "./application.js"
import { ApiError } from "./source.js"

function binary(): string {
  const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL("../../../../target/", import.meta.url))
  return join(target, "debug", process.platform === "win32" ? "nowui-compiler.exe" : "nowui-compiler")
}

// 仅将当前程序解析过的声明交给 Rust。不会重新读取磁盘上的旧源码。
async function validate(input: string): Promise<Diagnostic[]> {
  const response = await new Promise<string>((resolve, reject) => {
    const child = execFile(binary(), ["check"], { timeout: 30_000, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`Rust 语义检查未完成，需先构建 nowui-compiler。${stderr || error.message}`))
        else resolve(stdout)
      })
    child.stdin!.on("error", reject).end(input)
  })
  return JSON.parse(response)
}

export async function checkApplication(project: Project, root: string, entry: string): Promise<Diagnostic[]> {
  if (entry !== resolve(root, "src/main.ts")) return []
  const files = await project.program.getSourceFileNames()
  if (!files.some(name => name.includes("/node_modules/@nowui/api/"))) return []
  try {
    return await validate(JSON.stringify(await readApplication(project, root, entry)))
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return [{ code: error.code, severity: "error", span: error.span, message: error.reason }]
  }
}
