import { dirname, resolve } from "node:path"
import * as ts from "typescript/ast"
import { API } from "typescript/async"
import { readDiagnostics } from "../diagnostics.js"
import { createProject, sourcePath } from "../project.js"
import { Bindings, check } from "./bindings.js"
import { readClass, readLink } from "./declarations.js"
import { readOperation } from "./operations.js"
import { call, Reader } from "./syntax.js"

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

  const bindings = new Bindings(project)
  const { declarations, revision, lineStarts } = await bindings.read(root, entry)
  const reader = new Reader(bindings)
  const classes = []
  const operations = []
  for (const statement of declarations) {
    check(!statement.modifiers?.some(item => item.kind !== ts.SyntaxKind.ExportKeyword), statement,
      "声明不支持装饰器、默认导出或其他修饰符")
    if (ts.isClassDeclaration(statement)) {
      classes.push(statement)
      continue
    }
    const variable = statement.declarationList.declarations[0]!
    check(variable.initializer && !variable.type && ts.isIdentifier(variable.name), variable, "需要直接声明具名常量")
    const invocation = call(variable.initializer)
    const name = variable.name.text
    if (bindings.sdk(invocation.expression) === "Field.via") readLink(reader, name, invocation)
    else operations.push({ statement, name, invocation })
  }
  const models = []
  const contracts = []
  for (const declaration of classes) {
    const result = readClass(reader, declaration)
    if (result.kind === "model") models.push(result.model)
    else contracts.push(result.contract)
  }
  const actions = operations.map(op => readOperation(reader, op.statement, op.name, op.invocation))
  if (!actions.length || actions.length !== bindings.operations.size) {
    throw new Error("入口只能导出已声明的 API 操作，且至少需要一个操作")
  }
  return { revision, lineStarts, models, contracts, operations: actions }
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
