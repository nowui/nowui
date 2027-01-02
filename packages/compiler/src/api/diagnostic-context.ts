import { resolve } from "node:path"
import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import type { Diagnostic } from "../diagnostics.js"
import type { SourceSpan } from "../facts.js"
import { projectFiles } from "../symbols.js"
import { Bindings } from "./bindings.js"

// 只在出错的快照中核对。类型检查尚未通过时不能依赖上一版计划或上一版的保护标记。
export function protectedUse(bindings: Bindings) {
  for (const { node, name } of bindings.sdkUses()) {
    if (name === "authentication") return true
    if (name !== "Field") continue
    const method = node.parent
    if (ts.isImportSpecifier(method) || ts.isExportSpecifier(method)) continue
    if (!ts.isPropertyAccessExpression(method) || method.expression !== node) return true
    if (["password", "verificationCode", "masked"].includes(method.name.text)) return true
    if (method.name.text !== "text") continue
    const call = method.parent
    if (!ts.isCallExpression(call) || call.arguments.length !== 1) return true
    const options = call.arguments[0]!
    if (!ts.isObjectLiteralExpression(options) || options.properties.some(option =>
      !ts.isPropertyAssignment(option) || !ts.isIdentifier(option.name) || option.name.text === "sensitive")) return true
  }
  return false
}

function reason(code: string) {
  switch (code) {
    case "NUI1001": return "无法核实此处的 API 声明或调用。"
    case "TS2307": return "无法解析导入的模块或其类型声明。"
    case "TS2304": return "找不到引用的名称。"
    case "TS2339": return "当前类型没有该成员。"
    case "TS2322": return "赋值与目标类型不一致。"
    case "TS2345": return "实参与参数类型不一致。"
    case "TS2769": return "没有匹配的调用签名。"
    default: return "请按诊断码核对标记位置，原始诊断可能包含受保护内容。"
  }
}

export function withoutDetails(item: Diagnostic, sources?: ReadonlySet<string>): Diagnostic {
  let span: SourceSpan | null = item.span
  if (sources && span && !sources.has(span.file) && span.file !== "tsconfig.json") span = null
  const suggestion = item.code === "NUI1001" ? "核对标记位置的 SDK 声明、绑定和实际用途。" : item.suggestion
  return { ...item, span, message: reason(item.code), suggestion,
    ...(item.related && { related: item.related.map(info => withoutDetails(info, sources)) }) }
}

export async function safeTypeDiagnostics(project: Project, root: string, entry: string, diagnostics: Diagnostic[],
  loaded?: Awaited<ReturnType<typeof projectFiles>>) {
  if (!diagnostics.length) return diagnostics
  const files = loaded ?? await projectFiles(root, project)
  const sdk = (await project.program.getSourceFileNames()).some(name => name.includes("/node_modules/@nowui/api/"))
  const sources = new Set<string>()
  let importsSdk = false
  for (const { file, source } of files.values()) {
    if (!file.startsWith("../") && !source.isDeclarationFile) sources.add(file)
    if (source.statements.some(item => (ts.isImportDeclaration(item) || ts.isExportDeclaration(item)) &&
      item.moduleSpecifier && ts.isStringLiteral(item.moduleSpecifier) && item.moduleSpecifier.text === "@nowui/api")) {
      importsSdk = true
    }
  }
  if (!sdk && !importsSdk && (entry !== resolve(root, "src/main.ts") ||
    !diagnostics.some(item => item.code === "TS2307" || !item.span))) return diagnostics
  const bindings = new Bindings(project, root)
  try {
    await bindings.read(entry, files)
    const unresolved = diagnostics.some(item => ["TS2304", "TS2305", "TS2307", "TS2724"].includes(item.code))
    if (!unresolved && !protectedUse(bindings)) return diagnostics
  } catch {
    // 缺包、删稿或绑定未完成时仍保留原诊断位置，不输出未经核实的源码片段。
  }
  for (const { file, source } of files.values()) {
    if (!file.startsWith("../") || source.isDeclarationFile) continue
    const metadata = await project.program.getSourceFileMetadata(source.fileName)
    const directory = metadata?.packageJsonDirectory
    const owner = directory && bindings.workspace.packages.get(directory)
    if (owner && metadata.isFromExternalLibrary &&
      bindings.workspace.imports.some(site => site.providerId === owner.identity.id)) sources.add(file)
  }
  return diagnostics.map(item => withoutDetails(item, sources))
}
