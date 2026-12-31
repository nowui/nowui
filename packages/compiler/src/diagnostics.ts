import { relative, sep } from "node:path"
import * as ts from "typescript/ast"
import {
  DiagnosticCategory,
  flattenDiagnosticMessage,
  sortAndDeduplicateDiagnostics,
  type Diagnostic as TypeScriptDiagnostic,
  type Program,
} from "typescript/async"
import type { SourceSpan } from "./facts.js"

export function suppressedCheck(source: ts.SourceFile, file: string): SourceSpan | undefined {
  if (!/@ts-/i.test(source.text)) return
  const scanner = ts.createScanner(false, source.languageVariant, source.text)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFile; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue
    if (!/@ts-(?:nocheck|ignore|expect-error)\b/i.test(scanner.getTokenText())) continue
    return { file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() }
  }
}

export interface Diagnostic {
  readonly code: string
  readonly severity: "error" | "warning" | "suggestion" | "message"
  readonly message: string
  readonly suggestion: string
  readonly span: SourceSpan | null
  readonly related?: readonly Diagnostic[]
}

function suggestion(item: TypeScriptDiagnostic): string {
  switch (item.code) {
    case 2307: return "核对模块名、公开导出路径和当前包已安装的直接依赖。"
    case 2304: return "核对拼写并从声明所在模块导入该名称。"
    case 2339: return "核对接收对象的声明和可用成员。"
    case 2322:
    case 2345: return "对照目标类型检查实际值，特别核对缺项和空值。"
    case 7006: return "为形参声明类型，或让调用处提供可推导的参数类型。"
    default:
      return !item.fileName || item.fileName.endsWith(".json")
        ? "检查 tsconfig、入口和引用工程的配置。"
        : "按 TypeScript 提示核对标记位置的语法和声明类型。"
  }
}

function diagnostic(root: string, item: TypeScriptDiagnostic): Diagnostic {
  const result: Diagnostic = {
    code: `${item.source || "TS"}${item.code}`,
    severity: severity(item.category),
    message: flattenDiagnosticMessage(item, "\n"),
    suggestion: suggestion(item),
    span: null,
  }
  const related = item.relatedInformation?.map(info => diagnostic(root, info))
  if (!item.fileName || item.pos < 0) return related ? { ...result, related } : result
  const file = relative(root, item.fileName).split(sep).join("/")
  const span = { file, start: item.pos, end: item.end }
  return related ? { ...result, span, related } : { ...result, span }
}

function severity(category: DiagnosticCategory): Diagnostic["severity"] {
  switch (category) {
    case DiagnosticCategory.Error: return "error"
    case DiagnosticCategory.Warning: return "warning"
    case DiagnosticCategory.Suggestion: return "suggestion"
    case DiagnosticCategory.Message: return "message"
  }
}

export async function readDiagnostics(root: string, program: Program): Promise<Diagnostic[]> {
  const groups = await Promise.all([
    program.getConfigFileParsingDiagnostics(),
    program.getProgramDiagnostics(),
    program.getGlobalDiagnostics(),
    program.getSyntacticDiagnostics(),
    program.getBindDiagnostics(),
    program.getSemanticDiagnostics(),
  ])
  return sortAndDeduplicateDiagnostics(groups.flat()).map(item => diagnostic(root, item))
}
