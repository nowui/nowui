import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, location } from "./api/source.js"
import type { ClientInstallation } from "./consumer.js"
import type { ConsumerCall, ListUpdateSite } from "./facts.js"
import { unwrap } from "./literals.js"
import { original } from "./pages.js"

function named(node: ts.Node, name: string): node is ts.MethodDeclaration | ts.PropertyAssignment {
  return (ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node)) &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === name
}

function enclosingFunction(node: ts.Node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLikeDeclaration(parent)) return parent
  }
}

// 同一个 setup 可有多个返回分支。只接同一返回对象中 render 实际使用的列表状态。
function listSetters(bindings: ReadonlyMap<ts.Node, ts.CallExpression>) {
  const pages = new Map<ts.Node, Map<ts.Node, ts.CallExpression>>()
  for (const [element, state] of bindings) {
    const fn = enclosingFunction(element)
    const render = fn && ts.isPropertyAssignment(fn.parent) ? fn.parent : fn
    if (!render || !named(render, "render") || !ts.isObjectLiteralExpression(render.parent) ||
      enclosingFunction(render) !== enclosingFunction(state)) continue
    const variable = state.parent
    if (!ts.isVariableDeclaration(variable) || !ts.isArrayBindingPattern(variable.name)) continue
    const setter = variable.name.elements[1]
    if (!setter || !ts.isBindingElement(setter)) continue
    const setters = pages.get(render.parent) ?? new Map<ts.Node, ts.CallExpression>()
    setters.set(setter, state)
    pages.set(render.parent, setters)
  }
  return pages
}

// 两个钩子分别可达同一处请求，仍可能有提前返回或异步条件。这里只追具名函数和常量别名。
async function loader(project: Project, value: ts.Expression) {
  const seen = new Set<ts.Node>()
  let node = unwrap(value)
  while (ts.isIdentifier(node)) {
    const decl = await original(project, node)
    if (!decl || seen.has(decl)) return
    if (ts.isFunctionDeclaration(decl)) return decl
    if (!ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isVariableDeclarationList(decl.parent) ||
      !(decl.parent.flags & ts.NodeFlags.Const)) return
    seen.add(decl)
    node = unwrap(decl.initializer)
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node
}

export async function listUpdates(project: Project, bindings: ReadonlyMap<ts.Node, ts.CallExpression>,
  lifecycle: readonly ts.Node[], installation: ClientInstallation, calls: readonly ConsumerCall[]) {
  const updates: ListUpdateSite[] = []
  const projection = installation.projection
  if (!projection || !calls.length) return { updates }
  const pages = listSetters(bindings)
  const outputs = new Map(projection.operations.filter(o => o.kind === "query" &&
    (o.output?.kind === "page" || o.output?.kind === "list")).map(o => [o.name, o.output.name]))
  // Consumer.collect 将同一个调用位置同时交给 calls 和本次 AST 索引。
  const members = new Map(calls.map(call => [call.span, outputs.get(call.name)]))
  for (const hook of lifecycle) {
    const setters = pages.get(hook.parent)
    if (!setters || !named(hook, "onShow") || !ts.isObjectLiteralExpression(hook.parent) ||
      hook.parent.properties.some(p => ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name))) continue
    let fn: ts.Node = ts.isMethodDeclaration(hook) ? hook : hook.initializer
    let load: ts.Node | undefined
    if (ts.isPropertyAssignment(hook) && ts.isIdentifier(unwrap(hook.initializer))) {
      load = hook.parent.properties.find(p => named(p, "onLoad"))
      if (!load || !ts.isPropertyAssignment(load)) continue
      const exit = hook.parent.parent
      if (!ts.isReturnStatement(exit) || !ts.isBlock(exit.parent) || !ts.isFunctionLikeDeclaration(exit.parent.parent) ||
        exit.parent.statements.some(s => s !== exit && !ts.isVariableStatement(s) && !ts.isFunctionDeclaration(s))) continue
      const shared = await loader(project, hook.initializer)
      if (!shared || shared.parameters.length || shared !== await loader(project, load.initializer)) continue
      fn = shared
    }
    if (!(ts.isMethodDeclaration(fn) || ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) ||
      !fn.body || !ts.isBlock(fn.body) || fn.asteriskToken ||
      !fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) continue
    for (const statement of fn.body.statements) {
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue
      const call = statement.expression
      const argument = call.arguments[0]
      if (!ts.isIdentifier(call.expression) || call.questionDotToken || call.typeArguments || call.arguments.length !== 1 ||
        !argument || !ts.isPropertyAccessExpression(argument) || argument.questionDotToken ||
        !ts.isIdentifier(argument.expression) || !ts.isIdentifier(argument.name) || argument.name.text !== "list") continue
      const [setter, result] = await Promise.all([original(project, call.expression), original(project, argument.expression)])
      const state = setter && setters.get(setter)
      if (!state || !result || !ts.isVariableDeclaration(result) || !ts.isIdentifier(result.name) || result.type ||
        !ts.isVariableDeclarationList(result.parent) || !(result.parent.flags & ts.NodeFlags.Const) ||
        !ts.isVariableStatement(result.parent.parent) || result.parent.parent.parent !== fn.body ||
        result.end > statement.pos || !result.initializer || !ts.isAwaitExpression(result.initializer) ||
        !ts.isCallExpression(result.initializer.expression)) continue
      const request = result.initializer.expression
      const querySpan = installation.requests.get(request)
      if (!querySpan || request.typeArguments || !ts.isIdentifier(request.expression) ||
        members.get(querySpan) !== argument.name.text) continue
      const [member, api] = await Promise.all([original(project, argument.name), original(project, request.expression)])
      if (!member || !ts.isPropertySignatureDeclaration(member) || member.getSourceFile() !== api?.getSourceFile()) continue
      if (load) {
        const input = request.arguments[1]
        if (result.parent.parent !== fn.body.statements[0] || result.parent.declarations.length !== 1 ||
          statement !== fn.body.statements[1] || !input || !ts.isObjectLiteralExpression(input) || input.properties.length) continue
        const duplicate = new ApiError(location(load), "首次展示时，onLoad 和 onShow 会重复发起同一列表查询",
          "请把列表加载保留在 onShow，onLoad 只做实例初始化。", [
            new ApiError(querySpan, "两个钩子都从此处加载列表").diagnostic,
            new ApiError(location(hook), "此处已注册展示加载").diagnostic,
          ]).diagnostic
        return { updates, duplicate }
      }
      updates.push({ querySpan, resultSpan: location(result.name), receiverSpan: location(argument.expression),
        memberSpan: location(argument.name), callSpan: location(call), setterSpan: location(call.expression),
        argumentSpan: location(argument), stateSpan: location(state) })
    }
  }
  return { updates }
}
