import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { checkLiteralLabel, type componentSites } from "./components.js"
import type { ComponentSite } from "./facts.js"
import { directPages, original, type checkClientCalls } from "./pages.js"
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
  bindings: Awaited<ReturnType<typeof checkClientCalls>>, states: ReadonlySet<ts.CallExpression>) {
  if (!sites.dialogs.size) return
  function decision(name: string, value: ts.Node) {
    const body = actions.get(value)
    return { name, value, body, calls: body && calls(body) }
  }
  const updatesState = (call: ts.CallExpression) => bindings.setters.has(call.expression)
  function onlyLocal(call: ts.CallExpression) {
    const arg = call.arguments.length === 1 && call.arguments[0]
    return arg && updatesState(call) && (ts.isLiteralExpression(arg) || arg.kind === ts.SyntaxKind.TrueKeyword ||
      arg.kind === ts.SyntaxKind.FalseKeyword || arg.kind === ts.SyntaxKind.NullKeyword)
  }

  const pages = directPages(bindings.renders, sites.pageRoots,
    s => ts.isVariableStatement(s) || ts.isFunctionDeclaration(s))

  // 一个展示只交付一次决定。另一个决定内的关闭和未绑定的本地函数都不是独立出口。
  async function checkExit(page: ts.Node, open: ts.Node, state: ts.ArrayBindingPattern,
    initial: ts.CallExpression, exits: ReturnType<typeof decision>[]) {
    const decl = state.parent
    if (!ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) ||
      !(decl.parent.flags & ts.NodeFlags.Const) || pages.get(decl.parent.parent.parent) !== page) return
    // 改 key 可以卸载当前页面及其弹窗，不能据旧状态断言下一次还在。
    if (!ts.isJsxElement(page) || page.openingElement.attributes.properties.some(attr =>
      ts.isJsxSpreadAttribute(attr) || ts.isIdentifier(attr.name) && attr.name.text === "key")) return
    const setter = state.elements[1]
    if (!setter || !ts.isBindingElement(setter) || !setter.name || !ts.isIdentifier(setter.name)) return
    const symbol = await project.checker.getSymbolAtLocation(setter.name)
    const refs = symbol && bindings.references.get(symbol)
    if (!refs) return
    const writes = new Set<ts.CallExpression>()
    for (const ref of refs) {
      if (ref === setter.name) continue
      const call = ref.parent
      if (!ts.isCallExpression(call) || call.expression !== ref || !onlyLocal(call)) return
      writes.add(call)
    }
    const last = (list: ts.CallExpression[]) => list.findLast(call => writes.has(call))
    const stuck = exits.find(({ value, body, calls }) => {
      if (!body || !calls?.every(onlyLocal) || !ts.isFunctionLikeDeclaration(body.parent) ||
        !(ts.isIdentifier(unwrap(value)) || unwrap(value) === body.parent) ||
        body.parent.parameters.length || body.parent.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return false
      const write = last(calls)
      return !write || literalTrue(write.arguments[0]!)
    })
    if (!stuck?.calls) return

    // 必须有实际的开启来源。转交 setter、条件写和任何另有使用的关闭函数均保留待核。
    let opens = initial.arguments[0]?.kind === ts.SyntaxKind.TrueKeyword
    for (const [element, button] of sites.controls) {
      if (opens) break
      if (element.parent !== page || button.name !== "Button" || button.key ||
        button.attributes.some(attr => attr.kind === "spread" && attr.dynamic)) continue
      const props = active(button, sites)
      const click = props.get("onClick"), disabled = props.get("disabled")
      if (!click || disabled && unwrap(disabled).kind !== ts.SyntaxKind.FalseKeyword) continue
      const body = actions.get(click), direct = body && calls(body)
      const write = direct && last(direct)
      if (write && direct?.every(onlyLocal) && literalTrue(write.arguments[0]!)) opens = true
    }
    if (!opens) return
    const closing = new Set<ts.Identifier>()
    for (const call of writes) {
      if (literalTrue(call.arguments[0]!)) continue
      let fn: ts.Node = call
      while (fn.parent && !ts.isFunctionLikeDeclaration(fn)) fn = fn.parent
      if (exits.some(exit => unwrap(exit.value) === fn)) continue
      const name = ts.isFunctionDeclaration(fn) ? fn.name :
        ts.isVariableDeclaration(fn.parent) && fn.parent.initializer === fn ? fn.parent.name : undefined
      if (!name || !ts.isIdentifier(name)) return
      closing.add(name)
    }
    if (closing.size) {
      const names = [...closing]
      const symbols = await project.checker.getSymbolAtLocation(names)
      for (const [i, symbol] of symbols.entries()) {
        const uses = symbol && bindings.references.get(symbol)
        if (!uses || uses.some(ref => ref !== names[i] && !exits.some(exit => unwrap(exit.value) === ref))) return
      }
    }
    const related = [new ApiError(location(open), "弹窗在这里读取开启状态").diagnostic]
    const action = last(stuck.calls) ?? stuck.calls.at(-1)
    if (action) related.push(new ApiError(location(action), "此动作结束时弹窗仍然开启").diagnostic)
    throw new ApiError(location(stuck.value), stuck.name + "后弹窗仍然开启，本次展示无法再次确认或取消",
      "请在决定完成后关闭弹窗，或提供独立的关闭入口。", related)
  }

  for (const [element, { site, buttons }] of sites.dialogs) {
    const props = active(site, sites)
    const title = props.get("title")
    if (title) checkLiteralLabel(title, "弹窗标题须为有效的非空白文字")
    const accept = props.get("onConfirm")
    const dismiss = props.get("onCancel")
    const confirm = accept && decision("确认", accept)
    const cancel = dismiss && decision("取消", dismiss)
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
    const mounted = sites.pageRoots.has(element.parent) && !site.key &&
      !site.attributes.some(attr => attr.kind === "spread" && attr.dynamic)
    const repeat = buttons.length || confirm?.body && cancel?.body === confirm.body
    if (!ts.isIdentifier(visible) || !mounted && !repeat) continue
    const state = await original(project, visible)
    if (!state || !ts.isBindingElement(state) || !ts.isArrayBindingPattern(state.parent) || state.parent.elements[0] !== state) continue
    const decl = state.parent.parent
    if (!ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isCallExpression(decl.initializer) || !states.has(decl.initializer)) continue
    // 关闭动作可以共用。只有确认动作还直接改写另一份状态时，才有独立提交的证据。
    if (repeat && confirm?.body && confirm.calls) {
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
    if (mounted) await checkExit(element.parent, open, state.parent, decl.initializer, exits)
  }
}
