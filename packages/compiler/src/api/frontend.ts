import { dirname, resolve } from "node:path"
import * as ts from "typescript/ast"
import { API } from "typescript/async"
import { readDiagnostics } from "../diagnostics.js"
import { createProject, sourcePath } from "../project.js"
import { readApplication } from "./application.js"

async function readInput(config: string, file: string) {
  const root = dirname(config)
  const entry = sourcePath(root, file)
  await using api = new API({ cwd: root, runExternalCode: false })
  const { snapshot, id } = await createProject(api, config, entry)
  const project = snapshot.getProject(id)
  if (!project) throw new Error("入口工程未加载")
  const errors = (await readDiagnostics(root, project.program)).filter(item => item.severity === "error")
  if (errors.length) {
    const messages = []
    for (const item of errors.slice(0, 32)) {
      const source = item.span && await project.program.getSourceFile(resolve(root, item.span.file))
      const point = item.span && source?.getLineAndCharacterOfPosition(item.span.start)
      const at = item.span && point ? `${item.span.file}:${point.line + 1}:${point.character + 1}` : config
      messages.push(`${at} ${item.code} ${item.message}`)
    }
    if (errors.length > messages.length) messages.push(`另有 ${errors.length - messages.length} 条诊断`)
    throw new Error(messages.join("\n"))
  }

  return await readApplication(project, root, entry)
}

try {
  const [, , config, entry] = process.argv
  if (!config || !entry) throw new Error("需要 tsconfig 路径和相对入口")
  const input = await readInput(resolve(config), entry)
  process.stdout.write(JSON.stringify(input))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
