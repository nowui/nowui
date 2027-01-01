import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { checkLiteralLabel, type componentSites } from "./components.js"
import type { ComponentSite } from "./facts.js"
import { original } from "./pages.js"
import { wrapped } from "./symbols.js"

type Sites = Awaited<ReturnType<typeof componentSites>>
export const extraActions = ["footer", "onClose"]

function unwrap(node: ts.Node) {
  while (wrapped(node)) node = node.expression
  return node
}

function literalTrue(value: ts.Node) {
  return unwrap(value).kind === ts.SyntaxKind.TrueKeyword || ts.isJsxAttribute(value.parent) && !value.parent.initializer
}

// 条件卸载和提前返回都可结束展示。只核无条件返回的 JSX。
function alwaysMounted(root: ts.Node) {
  while (ts.isJsxElement(root.parent) || ts.isJsxFragment(root.parent) || wrapped(root.parent)) root = root.parent
  const parent = root.parent
  if (ts.isArrowFunction(parent)) return parent.body === root
  return ts.isReturnStatement(parent) && ts.isBlock(parent.parent) && ts.isFunctionLikeDeclaration(parent.parent.parent) &&
    parent.parent.statements.every(s => s === parent || ts.isVariableStatement(s) || ts.isFunctionDeclaration(s))
}

// 只核处理器直接做的事。异步完成、分支和外部动作不能当作没有出口。
function calls(body: ts.ConciseBody) {
  const direct: ts.CallExpression[] = []
  for (const stmt of ts.isBlock(body) ? body.statements : [body]) {
    if (ts.isEmptyStatement(stmt)) continue
    const value = ts.isExpressionStatement(stmt) || ts.isReturnStatement(stmt) ? stmt.expression : stmt
    if (!value) break
    const call = unwrap(value)
    if (!ts.isCallExpression(call)) return
    direct.push(call)
    if (ts.isReturnStatement(stmt)) break
  }
  return direct
}

// 一个无参箭头原样转交确认动作时，比较真正被调的声明，不比较名称或函数正文。
export function forwarded(body: ts.ConciseBody) {
  const direct = calls(body)
  const call = direct?.length === 1 && direct[0]
  if (call && !call.arguments.length) {
    const target = unwrap(call.expression)
    if (ts.isIdentifier(target)) return target
  }
}

function active(site: ComponentSite, sites: Sites) {
  const props = new Map<string, ts.Node>()
  for (const attr of site.attributes) {
    for (const prop of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
      if (site.name === "Dialog" && extraActions.includes(prop.name))
        throw new ApiError(prop.nameSpan, "弹窗只能通过 onConfirm 和 onCancel 声明底部动作")
      if (!prop.overriddenBy && !prop.uncertain) props.set(prop.name, sites.values.get(prop)!)
    }
  }
  return props
}

export async function checkDialogs(project: Project, sites: Sites, actions: ReadonlyMap<ts.Node, ts.ConciseBody>,
  setters: ReadonlySet<ts.Node>, states: ReadonlySet<ts.CallExpression>) {
  function decision(value: ts.Node) {
    const body = actions.get(value)
    return { value, body, calls: body && calls(body) }
  }
  const updatesState = (call: ts.CallExpression) => setters.has(call.expression)
  function onlyLocal(call: ts.CallExpression) {
    const arg = call.arguments.length === 1 && call.arguments[0]
    return arg && updatesState(call) && (ts.isLiteralExpression(arg) || arg.kind === ts.SyntaxKind.TrueKeyword ||
      arg.kind === ts.SyntaxKind.FalseKeyword || arg.kind === ts.SyntaxKind.NullKeyword)
  }
  for (const [element, { site, buttons }] of sites.dialogs) {
    const props = active(site, sites)
    const title = props.get("title")
    if (title) checkLiteralLabel(title, "弹窗标题须为有效的非空白文字")
    const accept = props.get("onConfirm")
    const dismiss = props.get("onCancel")
    const confirm = accept && decision(accept)
    const cancel = dismiss && decision(dismiss)
    const exits = [confirm, cancel].filter(x => x !== undefined)
    check(exits.length, element, "请为弹窗明确声明确认或取消动作")
    check(!exits.every(exit => exit.calls?.length === 0), exits[0]!.value, "弹窗不能只声明空动作")
    const open = props.get("open")
    if (!open) continue
    const visible = unwrap(open)
    if (literalTrue(open) && alwaysMounted(element)) {
      check(!exits.every(exit => exit.calls?.every(onlyLocal)), open,
        "弹窗始终开启，当前动作只更新了未控制展示的状态", "请将 open 绑定到实际控制弹窗展示的状态。")
    }
    if (!confirm?.body || !confirm.calls || !ts.isIdentifier(visible) || !buttons.length && cancel?.body !== confirm.body) continue
    const state = await original(project, visible)
    if (!state || !ts.isBindingElement(state) || !ts.isArrayBindingPattern(state.parent) || state.parent.elements[0] !== state) continue
    const decl = state.parent.parent
    if (!ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isCallExpression(decl.initializer) || !states.has(decl.initializer)) continue
    // 关闭动作可以共用。只有确认动作还直接改写另一份状态时，才有独立提交的证据。
    for (const call of confirm.calls) {
      if (!updatesState(call)) continue
      const target = unwrap(call.expression)
      const setter = ts.isIdentifier(target) && await original(project, target)
      if (!setter || !ts.isBindingElement(setter) || setter.parent === state.parent) continue
      const related = [new ApiError(location(confirm.value), "确认处理器在这里绑定").diagnostic,
        new ApiError(location(call), "该动作还会更新展示以外的状态").diagnostic]
      if (cancel?.body === confirm.body) throw new ApiError(location(cancel.value),
        "取消动作不能重复提交确认结果", "请为取消绑定独立动作，关闭逻辑可以共用。", related)
      for (const button of buttons) {
        const fields = active(button, sites)
        const disabled = fields.get("disabled")
        if (disabled && literalTrue(disabled)) continue
        const click = fields.get("onClick")
        if (click && actions.get(click) === confirm.body)
          throw new ApiError(location(click), "弹窗正文按钮重复提交同一确认动作", "请仅保留弹窗的确认入口。", related)
      }
      break
    }
  }
}
