import * as ts from "typescript/ast"
import { SymbolFlags, type Project } from "typescript/async"
import { checkSpread, isChoice, isInput, type componentSites } from "./components.js"
import { checkDialogs, extraActions, forwarded } from "./dialogs.js"
import { check, location, paths } from "./api/source.js"
import type { EventHandler } from "./evaluation.js"
import type { PageSite, SourceSpan, StateSite } from "./facts.js"
import { original, reassigned, type checkClientCalls } from "./pages.js"
import { wrapped } from "./symbols.js"

// 只检查本层可能提前返回的路径，内层函数的 return 不会跳过本次状态调用。
function returns(node: ts.Node): boolean {
  if (ts.isFunctionLike(node)) return false
  if (ts.isReturnStatement(node)) return true
  for (const child of node.childrenIter()) if (returns(child)) return true
  return false
}

export function checkStates(calls: readonly ts.CallExpression[], pages: Map<ts.Node, PageSite | undefined>,
  components: Map<ts.Node, SourceSpan>): StateSite[] {
  const exits = new Map<ts.Block, ts.Statement | undefined>()
  return calls.map(call => {
    const initial = call.arguments[0]
    check(initial && call.arguments.length === 1 && !ts.isSpreadElement(initial), call, "请直接提供状态初值")
    const bindings: SourceSpan[] = []
    let statement: ts.Node = call.parent
    if (ts.isVariableDeclaration(statement) && statement.initializer === call &&
      ts.isVariableDeclarationList(statement.parent)) {
      const name = statement.name
      if (ts.isIdentifier(name)) bindings.push(location(name))
      else {
        check(ts.isArrayBindingPattern(name), name, "请按顺序绑定状态和更新函数")
        for (const part of name.elements) {
          if (ts.isOmittedExpression(part)) continue
          check(part.name && ts.isIdentifier(part.name) && !part.dotDotDotToken && !part.initializer, part, "请直接绑定状态标识符")
          bindings.push(location(part.name))
        }
      }
      statement = statement.parent.parent
    }
    const block = statement.parent
    check((ts.isVariableStatement(statement) || ts.isExpressionStatement(statement)) && ts.isBlock(block) &&
      ts.isFunctionLikeDeclaration(block.parent) && !block.parent.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword),
      call, "useState 须在同步 setup 或具名组件函数体中按固定顺序直接调用")
    const owner = pages.get(block.parent)?.declaration ?? components.get(block.parent)
    check(owner, call, "无法确定 useState 所属的页面或具名组件")
    if (!exits.has(block)) exits.set(block, block.statements.find(returns))
    const exit = exits.get(block)
    check(!exit || exit.pos > statement.pos, call, "提前返回可能跳过此次 useState 调用")
    return { owner, span: location(call), initialSpan: location(initial), bindings }
  })
}

async function handler(project: Project, value: ts.Node, required = true) {
  const seen = new Set<ts.Node>()
  let stable = true
  while (!seen.has(value)) {
    seen.add(value)
    if (wrapped(value)) value = value.expression
    else if (ts.isShorthandPropertyAssignment(value)) value = value.name
    else if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) {
      const name = ts.isIdentifier(value) ? value : value.name
      check(ts.isIdentifier(name), name, "请使用可定位的具名处理器")
      const decl = await original(project, name)
      if (!decl || !paths.has(decl.getSourceFile())) return
      if (ts.isFunctionDeclaration(decl)) return stable ? decl.body : undefined
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        if (!ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const)) stable = false
        value = decl.initializer
      } else if (ts.isPropertyAssignment(decl)) value = decl.initializer
      else if (ts.isShorthandPropertyAssignment(decl)) value = decl.name
      else return
    } else break
  }
  if (ts.isArrowFunction(value) || ts.isMethodDeclaration(value) || ts.isFunctionExpression(value) && value.name)
    return stable ? value.body : undefined
  check(!required, value, "请直接传具名处理器，绑定参数请使用箭头函数，不能传入调用结果")
}

// 只追组件解构的那个形参原样交给按钮的情形。组件名和实参各保留本次 JSX 的实际引用。
function* buttonInputs(value: ts.Identifier, binding: ts.BindingElement,
  sites: Awaited<ReturnType<typeof componentSites>>, bindings: Awaited<ReturnType<typeof checkClientCalls>>) {
  const pattern = binding.parent
  if (!ts.isObjectBindingPattern(pattern) || !ts.isParameterDeclaration(pattern.parent) ||
    binding.dotDotDotToken || binding.initializer) return
  const name = binding.propertyName ?? binding.name
  const fn = pattern.parent.parent
  if (!name || !ts.isIdentifier(name) || !ts.isFunctionLikeDeclaration(fn) || fn.parameters[0] !== pattern.parent ||
    !fn.body || pattern.parent.initializer) return
  const button = ts.isJsxExpression(value.parent) && value.parent.parent
  if (!button || !ts.isJsxAttribute(button)) return
  const open = button.parent.parent
  const element = ts.isJsxOpeningElement(open) ? open.parent : open
  const body = fn.body
  const first = ts.isBlock(body) ? body.statements[0] : undefined
  if (body !== element && !(ts.isBlock(body) && body.statements.length === 1 && first &&
    ts.isReturnStatement(first) && first.expression === element)) return
  const event = location(value)
  for (const use of sites.instances.get(fn) ?? []) {
    let argument: ts.Identifier | undefined
    const references = [event, ...use.references]
    for (const attr of use.attributes) {
      // 只有后续展开需要证明未覆盖该实参。前置展开不影响末次显式赋值。
      if (attr.kind === "spread") {
        if (argument && ts.isIdentifier(sites.values.get(attr)!)) references.push(attr.valueSpan)
      } else if (attr.name === name.text && !attr.overriddenBy && !attr.uncertain) {
        const node = sites.values.get(attr)!
        if (ts.isIdentifier(node) && ts.isJsxExpression(node.parent)) argument = node
      }
    }
    if (!argument) continue
    const target = bindings.jsxValues.get(argument)
    if (target) yield { event, references, argument, target }
  }
}

export async function checkEvents(project: Project, sites: Awaited<ReturnType<typeof componentSites>>,
  bindings: Awaited<ReturnType<typeof checkClientCalls>>, states: ReadonlySet<ts.CallExpression>) {
  const handlers: EventHandler[] = []
  const actions = new Map<ts.Node, ts.ConciseBody>()
  for (const site of sites.components) {
    if (site.origin.kind !== "sdk") continue
    const events = site.name === "Dialog" ? ["onConfirm", "onCancel"] :
      site.name === "Button" ? ["onClick"] : site.name === "Form" ? ["onSubmit"] :
      isInput(site.name) || site.name === "Switch" || isChoice(site.name) ? ["onChange"] : undefined
    if (!events) continue
    for (const attr of site.attributes) {
      if (attr.kind === "spread" && attr.dynamic) {
        const slots = site.name === "Dialog" ? [...events, ...extraActions] : events
        await checkSpread(project, sites.values.get(attr)!, slots, "无法核实动态展开中的事件处理器")
      }
      for (const prop of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
        if (!events.includes(prop.name)) continue
        const value = sites.values.get(prop)!
        const active = !prop.overriddenBy && !prop.uncertain
        const input = site.name === "Button" && sites.instances.size && ts.isIdentifier(value) ? value : undefined
        const symbol = input && bindings.jsxValues.get(input)
        const decl = symbol && symbol.flags & SymbolFlags.FunctionScopedVariable ? await symbol.valueDeclaration?.resolve() : undefined
        if (input && symbol && decl && ts.isBindingElement(decl)) {
          const uses = bindings.references.get(symbol)
          if (active && uses && !uses.some(reassigned)) {
            for (const source of buttonInputs(input, decl, sites, bindings)) handlers.push(source)
          }
          continue
        }
        const body = await handler(project, value)
        if (!active) continue
        handlers.push(value)
        if (body && sites.dialogs.size && (site.name === "Button" || site.name === "Dialog")) {
          const next = forwarded(body)
          actions.set(value, next ? await handler(project, next, false) ?? body : body)
        }
      }
    }
  }
  await checkDialogs(project, sites, actions, bindings, states)
  return handlers
}
