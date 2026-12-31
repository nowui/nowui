import * as ts from "typescript/ast"
import type { Diagnostic } from "../diagnostics.js"
import type { SourceSpan } from "../facts.js"

export function location(node: ts.Node): SourceSpan {
  const source = node.getSourceFile()
  const file = paths.get(source)
  if (!file) throw new Error("缺少当前程序的源码路径")
  return { file, start: node.getStart(), end: node.end }
}

export const paths = new WeakMap<ts.SourceFile, string>()

export class ConfigurationError extends Error {}

export class ApiError extends Error {
  readonly diagnostic: Diagnostic

  constructor(span: SourceSpan, message: string, suggestion = "按照 SDK 的公开写法修改标记处的声明或表达式。",
    related?: Diagnostic[]) {
    super(message)
    this.diagnostic = { code: "NUI1001", severity: "error", span, message, suggestion, ...(related && { related }) }
  }
}

export function checkComments(source: ts.SourceFile, file: string) {
  if (!/@ts-/i.test(source.text)) return
  const scanner = ts.createScanner(false, source.languageVariant, source.text)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFile; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue
    if (!/@ts-(?:nocheck|ignore|expect-error)\b/i.test(scanner.getTokenText())) continue
    const span = { file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() }
    throw new ApiError(span, "API 声明不能通过注释跳过类型检查", "删除该注释，逐项修复随后出现的类型错误。")
  }
}

export function fail(node: ts.Node, message: string, suggestion?: string): never {
  throw new ApiError(location(node), message, suggestion)
}

export function check(value: unknown, node: ts.Node, message: string, suggestion?: string): asserts value {
  if (!value) fail(node, message, suggestion)
}
