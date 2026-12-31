import * as ts from "typescript/ast"
import type { SourceSpan } from "../facts.js"

export function location(node: ts.Node): SourceSpan {
  const source = node.getSourceFile()
  const file = paths.get(source)
  if (!file) throw new Error("缺少当前程序的源码路径")
  return { file, start: node.getStart(), end: node.end }
}

export const paths = new WeakMap<ts.SourceFile, string>()

export function checkComments(source: ts.SourceFile, file: string) {
  if (!/@ts-/i.test(source.text)) return
  const scanner = ts.createScanner(false, source.languageVariant, source.text)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFile; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue
    if (!/@ts-(?:nocheck|ignore|expect-error)\b/i.test(scanner.getTokenText())) continue
    const { line, character } = source.getLineAndCharacterOfPosition(scanner.getTokenStart())
    throw new Error(`${file}:${line + 1}:${character + 1} API 声明不能通过注释跳过类型检查`)
  }
}

export function fail(node: ts.Node, message: string): never {
  const span = location(node)
  const { line, character } = node.getSourceFile().getLineAndCharacterOfPosition(span.start)
  throw new Error(`${span.file}:${line + 1}:${character + 1} [${span.start},${span.end}) ${message}`)
}

export function check(value: unknown, node: ts.Node, message: string): asserts value {
  if (!value) fail(node, message)
}
