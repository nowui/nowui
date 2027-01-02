import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import type { ClientSource } from "./client.js"
import type { StateSite } from "./facts.js"
import { imported } from "./lower-navigation.js"
import { directInput, stateBindings } from "./lower-state.js"

function receiver(expr: ts.Expression | undefined, name: string, at: ts.Node) {
  check(expr && ts.isPropertyAccessExpression(expr) && !expr.questionDotToken &&
    ts.isIdentifier(expr.expression) && expr.name.text === name, expr ?? at,
    "请直接读取本次解析结果的 " + name)
  return expr.expression
}

// 只承接一次静态解析、检查失败后抛错、由成功值初始化的直接状态。
export async function lowerPicker(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, client: ClientSource, picker: "DatePicker" | "TimePicker") {
  const [first, guard] = prefix
  check(first && ts.isVariableStatement(first) && first.declarationList.flags & ts.NodeFlags.Const,
    first ?? root, "选择器需要先用 Core 解析初值")
  const [decl, more] = first.declarationList.declarations
  check(decl && !more && ts.isIdentifier(decl.name) && decl.initializer && ts.isCallExpression(decl.initializer),
    more ?? first, "请单独声明本次解析结果")
  const call = decl.initializer, span = location(call)
  const core = client.core
  const site = core?.parses.find(p => p.span.file === span.file && p.span.start === span.start && p.span.end === span.end)
  const name = picker === "DatePicker" ? "DateOnly" : "TimeOnly"
  check(core && site?.name === name && site.via.length === 1 && !site.via[0]?.reexport &&
    site.via[0]?.moduleSpan, call.expression, "请从 Core 根入口直接导入 " + name + " 并调用 parse")
  const [literal, extra] = call.arguments
  check(literal && !extra && ts.isStringLiteralLikeNode(literal) && literal.text.isWellFormed(),
    extra ?? literal ?? call, "选择器初值须直接传入一个静态字符串")

  check(guard && ts.isIfStatement(guard) && !guard.elseStatement &&
    ts.isPrefixUnaryExpression(guard.expression) && guard.expression.operator === ts.SyntaxKind.ExclamationToken,
    guard ?? root, "请在解析失败时直接抛出错误")
  const tested = receiver(guard.expression.operand, "ok", guard.expression)
  const body = guard.thenStatement
  const stop = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : body
  check(stop && ts.isThrowStatement(stop) && ts.isNewExpression(stop.expression) &&
    ts.isIdentifier(stop.expression.expression) && stop.expression.expression.text === "Error" &&
    stop.expression.arguments?.length === 1 && ts.isStringLiteralLikeNode(stop.expression.arguments[0]!),
    body, "失败分支只支持直接抛出静态错误")

  const init = stateBindings(root, prefix.slice(2), state)
  check(!init.call.questionDotToken, init.call, "请直接初始化选择器状态")
  const read = receiver(init.initial, "value", init.call)
  const constructor = stop.expression.expression
  const [result, test, used, error] = await project.checker.getSymbolAtLocation([decl.name, tested, read, constructor])
  check(result && test === result, tested, "请检查本次解析结果")
  check(used === result, read, "初值须读取同一次解析的成功值")
  const source = await error?.valueDeclaration?.resolve()
  check(source && (await project.program.getSourceFileMetadata(source.getSourceFile().fileName))?.isDefaultLibrary,
    constructor, "失败分支须使用内置 Error")

  const { input, fields } = await directInput(project, root, picker, init.value, init.setter)
  const { pickerValue } = await import("./core.js")
  const initial = await pickerValue(name, literal)
  return { input, fields, init: {
    span: state.span, importSpan: await imported(project, init.id, client.sdk.name),
    initial, initialSpan: state.initialSpan, bindingSpan: state.bindings[0]!, setterSpan: state.bindings[1]!,
    coreDigest: core.digest, parse: { ...site, literal: literal.text, literalSpan: location(literal),
      resultSpan: location(decl.name), guardSpan: location(guard), guardReceiverSpan: location(tested),
      initialReceiverSpan: location(read) },
  } }
}
