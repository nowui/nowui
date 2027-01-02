import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { hasLabel } from "./components.js"
import { ApiError, check, location } from "./api/source.js"
import type { ClientFacts, NavigationSite, PageSite, SourceSpan, StateSite } from "./facts.js"
import { stateBinding, stateText } from "./lower-state.js"
import { children, clickAction, imported, navigateCall, routeArgument } from "./lower-navigation.js"
import { original } from "./pages.js"

type Field = NonNullable<NonNullable<PageSite["route"]>["result"]>[number]
type Finish = NonNullable<ClientFacts["finishes"]>[number]

function matches(node: ts.Node, span: SourceSpan) {
  const at = location(node)
  return at.file === span.file && at.start === span.start && at.end === span.end
}

async function action(project: Project, button: ts.JsxElement, prefix: readonly ts.Statement[], waiting: boolean) {
  const { click, handler } = clickAction(button)
  check(handler && ts.isIdentifier(handler), handler ?? click, "点击须绑定本页的具名动作")
  const fn = await original(project, handler)
  check(fn && ts.isFunctionDeclaration(fn) && fn.name && fn.body && !fn.typeParameters && !fn.asteriskToken &&
    !fn.parameters.length && prefix.includes(fn) && (waiting ? fn.modifiers?.length === 1 &&
      fn.modifiers[0]?.kind === ts.SyntaxKind.AsyncKeyword : !fn.modifiers?.length), handler,
    waiting ? "须绑定本页的具名异步导航动作" : "须绑定目标页的具名同步交付动作")
  return { fn, steps: fn.body.statements, at: { actionSpan: location(fn), actionNameSpan: location(fn.name) },
    trigger: { clickSpan: location(click), handlerSpan: location(handler) } }
}

function updateIn(step: ts.Statement | undefined, at: ts.Node) {
  check(step && ts.isIfStatement(step), step ?? at, "等待后须直接核对确认结果")
  check(!step.elseStatement, step.elseStatement ?? step, "取消或打开失败时不能执行其他动作")
  const guard = step.expression
  check(ts.isBinaryExpression(guard) && guard.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    ts.isPropertyAccessExpression(guard.left) && !guard.left.questionDotToken &&
    ts.isIdentifier(guard.left.expression) && guard.left.name.text === "outcome" &&
    ts.isStringLiteral(guard.right) && guard.right.text === "confirmed", guard, "须直接检查本次导航结果是否为 confirmed")
  const body = step.thenStatement
  const then = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : body
  check(then && ts.isExpressionStatement(then) && ts.isCallExpression(then.expression),
    body, "确认后只支持直接调用本次状态的更新函数")
  const call = then.expression
  check(ts.isIdentifier(call.expression) && !call.typeArguments && !call.questionDotToken && call.arguments.length === 1,
    call, "确认后只支持直接调用一次更新函数")
  const read = call.arguments[0]
  check(read && ts.isPropertyAccessExpression(read) && !read.questionDotToken && ts.isIdentifier(read.name) &&
    ts.isPropertyAccessExpression(read.expression) && !read.expression.questionDotToken &&
    read.expression.name.text === "value" && ts.isIdentifier(read.expression.expression), read ?? call,
    "须直接读取本次导航确认交付的原字段")
  return { guard: guard.left.expression, from: read.expression.expression, field: read.name, setter: call.expression, at: {
    guardSpan: location(guard), guardReceiverSpan: location(guard.left.expression), outcomeSpan: location(guard.left.name),
    confirmedSpan: location(guard.right), fieldSpan: location(read.name),
    update: { span: location(call), setterSpan: location(call.expression), argumentSpan: location(read),
      receiverSpan: location(read.expression.expression), memberSpan: location(read.expression.name) },
  } }
}

export async function lowerWait(project: Project, sdk: string, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, nav: NavigationSite, name: string, field: Field) {
  const [button, text, extra] = children(root)
  check(button && ts.isJsxElement(button), button ?? root, "需要发起导航的按钮")
  check(text && ts.isJsxElement(text), text ?? root, "需要显示选择结果的正文")
  check(!extra, extra ?? root, "不能跳过其他子项")
  const open = await action(project, button, prefix, true)
  const initState = stateBinding(root, prefix.filter(s => s !== open.fn), state)
  check(!initState.call.questionDotToken && !initState.call.typeArguments, initState.call, "请直接初始化文本状态")
  const { init, read, expressionSpan } = await stateText(project, sdk, text, state, initState)
  const [first, next, more] = open.steps
  check(first && ts.isVariableStatement(first) && first.declarationList.flags & ts.NodeFlags.Const &&
    first.declarationList.declarations.length === 1, first ?? open.fn, "须用单个常量接收导航结果")
  check(!more, more ?? open.fn, "导航只支持等待及确认一次交付")
  const value = first.declarationList.declarations[0]!
  const wait = value.initializer
  check(ts.isIdentifier(value.name) && wait && ts.isAwaitExpression(wait) && ts.isCallExpression(wait.expression) &&
    nav.awaitSpan && matches(wait, nav.awaitSpan), wait ?? value, "须直接等待本次导航并绑定结果")
  const navigation = await navigateCall(project, wait.expression, sdk, nav, name)
  // 路由实参是目标页按钮唯一的名称。交付字段和正文初值都允许空字符串。
  if (!hasLabel(navigation.parameter.value)) {
    throw new ApiError(navigation.parameter.valueSpan, "目标页按钮的正文参数须为非空白文字")
  }
  const update = updateIn(next, open.fn)
  const [bound, display, setter, write, received, guard, from, member] = await project.checker.getSymbolAtLocation([
    initState.value, read, initState.setter, update.setter, value.name, update.guard, update.from, update.field,
  ])
  check(bound && bound === display, read, "正文须引用原状态")
  check(setter && setter === write, update.setter, "更新函数须来自原状态")
  check(received && received === guard, update.guard, "判断须引用本次导航结果")
  check(received === from, update.from, "正文须取自本次导航结果")
  const decl = member?.declarations.length === 1 && await member.declarations[0]!.resolve()
  check(decl && ts.isPropertyAssignment(decl) && matches(decl.name, field.nameSpan) && update.field.text === field.name,
    update.field, "读取字段须绑定目标页的本次结果声明")
  return { init, text, expressionSpan, button, click: { ...open.trigger, navigation },
    action: { ...open.at, bindingSpan: location(value.name), awaitSpan: nav.awaitSpan, ...update.at } }
}

export async function lowerFinish(project: Project, sdk: string, submit: ts.JsxElement,
  statements: readonly ts.Statement[], finish: Finish, field: Field) {
  const done = await action(project, submit, statements, false)
  for (const stmt of statements) check(stmt === done.fn, stmt, "目标页不能有额外初始化")
  const [step, other] = done.steps
  check(step && ts.isExpressionStatement(step) && ts.isCallExpression(step.expression) &&
    ts.isIdentifier(step.expression.expression) && matches(step.expression, finish.span), step ?? done.fn,
    "请直接调用本页的结果交付函数")
  check(!other, other ?? done.fn, "提交动作只能交付一次")
  const importSpan = await imported(project, step.expression.expression, sdk)
  const argument = routeArgument(step.expression, field.name, true)
  return { ...done.trigger, ...done.at, call: { span: finish.span, importSpan, argument } }
}
