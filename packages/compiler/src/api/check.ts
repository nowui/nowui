import { execFile } from "node:child_process"
import { resolve } from "node:path"
import type { Project } from "typescript/async"
import type { Diagnostic } from "../diagnostics.js"
import type { SourceFacts } from "../facts.js"
import type { projectFiles } from "../symbols.js"
import { readApplication, type SelectedPages } from "./application.js"
import { ApiError } from "./source.js"
import { compilerVersion } from "./version.js"

// 仅将当前程序解析过的声明交给 Rust。不会重新读取磁盘上的旧源码。
async function validate(input: string): Promise<Diagnostic[]> {
  const response = await new Promise<string>((resolve, reject) => {
    const child = execFile("nowui-compiler", ["check", compilerVersion], { timeout: 30_000, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error) reject(new Error("Rust 语义检查未完成，请核对工具目录与版本。"))
        else resolve(stdout)
      })
    child.stdin!.on("error", reject).end(input)
  })
  return JSON.parse(response)
}

export async function checkApplication(project: Project, root: string, entry: string,
  files: Awaited<ReturnType<typeof projectFiles>>, revision: string, diagnostics: Diagnostic[]): Promise<SourceFacts["apiPages"]> {
  if (entry !== resolve(root, "src/main.ts")) return
  const names = await project.program.getSourceFileNames()
  if (!names.some(name => name.includes("/node_modules/@nowui/api/"))) return
  try {
    const pages: SelectedPages = []
    const input = await readApplication(project, root, entry, { files, pages })
    const errors = await validate(JSON.stringify(input))
    diagnostics.push(...errors)
    if (!errors.length && pages.length) {
      // 与计划一致，按应用选用集合的顺序排列，集合内保留成员原序。
      return { revision, planRevision: input.revision, pages: pages.sort((a, b) => a.order - b.order).map(p => p.site) }
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    diagnostics.push(error.diagnostic)
  }
}
