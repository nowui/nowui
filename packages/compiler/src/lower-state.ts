import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import { children, imported, inlineAction } from "./lower-navigation.js"
import type { StateSite } from "./facts.js"

// 只承接同一页面实例的一个状态，初值由各自的展示形状核对。
export function stateBindings(root: ts.JsxElement, prefix: readonly ts.Statement[], state: StateSite) {
  const [first, more] = prefix
  check(first && ts.isVariableStatement(first) && first.declarationList.flags & ts.NodeFlags.Const,
    first ?? root, "需要单个 const 状态绑定")
  check(!more, more ?? root, "状态页不能跳过其他语句")
  const [decl, next] = first.declarationList.declarations
  check(!next, next ?? first, "状态须单独声明")
  check(decl && ts.isArrayBindingPattern(decl.name) && decl.initializer && ts.isCallExpression(decl.initializer),
    decl ?? first, "请直接绑定状态和更新函数")
  const call = decl.initializer
  const at = location(call)
  check(at.file === state.span.file && at.start === state.span.start && at.end === state.span.end && ts.isIdentifier(call.expression),
    call, "需要本端直接导入的 useState")
  const [value, setter] = decl.name.elements
  check(state.bindings.length === 2 && decl.name.elements.length === 2 &&
    value && ts.isBindingElement(value) && value.name && ts.isIdentifier(value.name) &&
    setter && ts.isBindingElement(setter) && setter.name && ts.isIdentifier(setter.name),
    decl.name, "需要状态值和更新函数两个绑定")
  const initial = call.arguments[0]
  return { value: value.name, setter: setter.name, initial, call, id: call.expression }
}

export function stateBinding(root: ts.JsxElement, prefix: readonly ts.Statement[], state: StateSite) {
  const binding = stateBindings(root, prefix, state)
  const { initial, call } = binding
  check(initial && ts.isStringLiteral(initial) && initial.text.isWellFormed(), initial ?? call, "状态初值仅支持字符串字面量")
  return { ...binding, initial }
}

export async function lowerState(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, sdk: string) {
  const { value, setter, initial, id } = stateBinding(root, prefix, state)
  const [text, button, extra] = children(root)
  check(!extra, extra ?? root, "不能跳过其他子项")
  check(text && ts.isJsxElement(text) && button && ts.isJsxElement(button), text ?? root, "需要依次直接声明 Text 和 Button")
  const [expr, tail] = text.children
  check(!tail && expr && ts.isJsxExpression(expr) && !expr.dotDotDotToken && expr.expression &&
    ts.isIdentifier(expr.expression), tail ?? expr ?? text, "正文只支持直接读取状态标识符")
  const { click, handler, go: update } = inlineAction(button)
  check(ts.isIdentifier(update.expression) && !update.questionDotToken && update.arguments.length === 1,
    update, "请直接调用本次状态的更新函数")
  const argument = update.arguments[0]
  check(argument && ts.isStringLiteral(argument) && argument.text.isWellFormed(), argument ?? update,
    "状态更新仅支持字符串字面量")
  const [bound, read, write, invoked] = await project.checker.getSymbolAtLocation([
    value, expr.expression, setter, update.expression,
  ])
  check(bound && read === bound, expr.expression, "正文读取未绑定本次状态")
  check(write && invoked === write, update.expression, "更新函数未绑定本次状态")
  return {
    span: state.span, importSpan: await imported(project, id, sdk),
    initial: initial.text, initialSpan: state.initialSpan, bindingSpan: state.bindings[0]!, setterSpan: state.bindings[1]!,
    text, expressionSpan: location(expr.expression), button, clickSpan: location(click), handlerSpan: location(handler),
    update: { span: location(update), setterSpan: location(update.expression), value: argument.text, valueSpan: location(argument) },
  }
}
