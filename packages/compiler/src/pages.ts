import * as ts from "typescript/ast"
import { SymbolFlags, type Project, type Symbol as Binding } from "typescript/async"
import { ApiError, check, location, paths as sourcePaths } from "./api/source.js"
import { object } from "./api/syntax.js"
import { checkControlUse, isControl } from "./components.js"
import type { PageSite } from "./facts.js"
import { checkNavigations } from "./navigation.js"
import { batches, isArrayCallback, isArrayMember, ungroup } from "./symbols.js"

// 类型导入参与类型检查，但不会把另一份页面声明注册到当前应用。
export function importsValues(statement: ts.ImportDeclaration | ts.ExportDeclaration) {
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause
    return !statement.isTypeOnly && (!clause || !ts.isNamedExports(clause) || clause.elements.some(e => !e.isTypeOnly))
  }
  const clause = statement.importClause
  if (!clause) return true
  if (ts.isTypeOnlyImportDeclaration(clause)) return false
  const bindings = clause.namedBindings
  return !!clause.name || !bindings || ts.isNamespaceImport(bindings) || bindings.elements.some(e => !e.isTypeOnly)
}

export async function original(project: Project, node: ts.Identifier) {
  const symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? await project.checker.getShorthandAssignmentValueSymbol(node.parent)
    : await project.checker.getSymbolAtLocation(node)
  const target = symbol && symbol.flags & SymbolFlags.Alias ? await project.checker.getAliasedSymbol(symbol) : symbol
  return target?.valueDeclaration?.resolve()
}

async function checkSetup(project: Project, property: ts.ObjectLiteralElementLike, lifecycle: ts.Node[]) {
  let fn: ts.Node | undefined = property
  if (ts.isPropertyAssignment(property)) fn = property.initializer
  if (ts.isShorthandPropertyAssignment(property)) fn = property.name
  if (ts.isIdentifier(fn)) {
    fn = await original(project, fn)
    if (fn && ts.isVariableDeclaration(fn)) {
      check(ts.isVariableDeclarationList(fn.parent) && (fn.parent.flags & ts.NodeFlags.Const), property, "setup 必须绑定到确定的函数")
      fn = fn.initializer
    }
  }
  check(fn && sourcePaths.has(fn.getSourceFile()) && (ts.isMethodDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) ||
    ts.isFunctionDeclaration(fn)) && fn.body && !fn.asteriskToken &&
    !fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword), property, "setup 必须是可定位的同步函数")
  const render: ts.Node[] = []
  const hooks: PageSite["hooks"][number][] = []
  function collect(node: ts.Node) {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node)) {
      if (node.expression) result(node.expression)
      return
    }
    for (const child of node.childrenIter()) collect(child)
  }
  function result(value: ts.Expression) {
    value = ungroup(value)
    if (!ts.isObjectLiteralExpression(value)) return
    for (const item of value.properties) {
      if (!("name" in item) || !item.name || !(ts.isIdentifier(item.name) || ts.isStringLiteral(item.name))) continue
      const name = item.name.text
      if (name === "render") render.push(item)
      if (name === "onLoad" || name === "onShow" || name === "onHide" || name === "onDispose") {
        lifecycle.push(item)
        hooks.push({ name, span: location(item) })
      }
    }
  }
  if (ts.isBlock(fn.body)) collect(fn.body)
  else result(fn.body)
  return { fn, hooks, render }
}

function checkRoute(route: ts.Expression) {
  const fields = object(route, ["path", "params"])
  const path = fields.get("path")?.value
  check(path && ts.isStringLiteral(path) && path.text.startsWith("/"), path ?? route, "请直接声明以 / 开头的路由字符串")
  const keys: { name: string, span: ReturnType<typeof location> }[] = []
  const params = fields.get("params")?.value
  if (params) {
    const entries = object(params)
    check(entries.size, params, "无参路由请省略 params")
    for (const [name, { node, value }] of entries) {
      keys.push({ name, span: location(node) })
      check(ts.isStringLiteral(value) && value.text === "string", value, "路由参数须直接声明为 string")
    }
  }
  return { path, params, site: { span: location(route), pathSpan: location(path), params: keys } }
}

async function checkPage(project: Project, call: ts.CallExpression, lifecycle: ts.Node[]) {
  const declaration = call.parent
  check(ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
    ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) &&
    ts.isVariableStatement(declaration.parent.parent) && ts.isSourceFile(declaration.parent.parent.parent),
    call, "请用模块顶层具名常量直接声明页面")
  const options = call.arguments[0]
  check(!call.questionDotToken && !call.typeArguments && call.arguments.length === 1 &&
    options && ts.isObjectLiteralExpression(options), call, "请用 page 直接声明页面，由 route 推导参数")
  let route
  let setup
  for (const property of options.properties) {
    check("name" in property && property.name && ts.isIdentifier(property.name), property, "请直接声明页面属性，不能展开或计算属性名")
    if (property.name.text === "setup") {
      check(!setup, property, "不能重复声明 setup")
      setup = property
    } else {
      check(!route && property.name.text === "route" && ts.isPropertyAssignment(property), property, "请直接声明页面路由")
      route = checkRoute(property.initializer)
    }
  }
  check(setup, options, "请声明 setup")
  const { fn, hooks, render } = await checkSetup(project, setup, lifecycle)
  const site: PageSite = { declaration: location(declaration.name), span: location(call),
    setupSpan: location(fn), hooks, ...(route && { route: route.site }) }
  return { declaration, route, fn, site, render }
}

// 返回步进读取的变量，稍后按同一 TS 符号核实 i = i + 1。
function increment(node: ts.Node) {
  const step = node.parent
  if (ts.isPostfixUnaryExpression(step) || ts.isPrefixUnaryExpression(step)) {
    return step.operator === ts.SyntaxKind.PlusPlusToken ? node : undefined
  }
  if (!ts.isBinaryExpression(step) || step.left !== node) return
  const rhs = ungroup(step.right)
  if (step.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) {
    return ts.isNumericLiteral(rhs) && rhs.text === "1" ? node : undefined
  }
  if (step.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isBinaryExpression(rhs) ||
    rhs.operatorToken.kind !== ts.SyntaxKind.PlusToken) return
  const amount = ungroup(rhs.right), counter = ungroup(rhs.left)
  if (ts.isNumericLiteral(amount) && amount.text === "1" && ts.isIdentifier(counter)) return counter
}

// 只把同一计数变量推进到标准数组长度的循环视作遍历，单独的非空判断不算。
async function countedLoop(project: Project, node: ts.Node, read: ts.Node, symbol: Binding) {
  const { LessThanToken, GreaterThanToken } = ts.SyntaxKind
  for (let child = node.parent, loop = child.parent; loop; child = loop, loop = loop.parent) {
    if (ts.isFunctionLike(loop) || ts.isForOfStatement(loop) || ts.isForInStatement(loop)) return
    if (!ts.isForStatement(loop) && !ts.isWhileStatement(loop) && !ts.isDoStatement(loop)) continue
    if (ts.isForStatement(loop) && loop.initializer === child) return
    const condition = ts.isForStatement(loop) ? loop.condition : loop.expression
    const test = condition && ungroup(condition)
    if (!test || !ts.isBinaryExpression(test)) return
    const op = test.operatorToken.kind
    if (op !== LessThanToken && op !== GreaterThanToken) return
    const index = ungroup(op === LessThanToken ? test.left : test.right)
    const bound = ungroup(op === LessThanToken ? test.right : test.left)
    const variable = index === node.parent ? node : index
    if (!ts.isIdentifier(variable) || !ts.isPropertyAccessExpression(bound) || bound.name.text !== "length") return
    const [counter, length, previous] = await project.checker.getSymbolAtLocation([variable, bound.name, read])
    if (counter === symbol && previous === symbol && length && await isArrayMember(project, length)) return loop
    return
  }
}

export async function checkClientCalls(project: Project, sdk: string, files: Iterable<ts.SourceFile>) {
  const escaped = new Set<Binding>()
  const indirect = new Map<Binding, ts.Node>()
  const aliases = new Set<ts.Identifier>()
  const references = new Map<Binding, ts.Node[]>()
  const translations: ts.CallExpression[] = []
  const pages = new Map<ts.Node, ReturnType<typeof checkRoute>>()
  const iterations = new Set<ts.Node>()
  const lifecycle: ts.Node[] = []
  const renders: ts.Node[] = []
  const pageSites: PageSite[] = []
  const owners = new Map<ts.Node, PageSite | undefined>()
  const stateCalls: ts.CallExpression[] = []
  const navigation = new Set<ts.Node>()
  const paths = new Map<string, ts.StringLiteral>()
  for (const source of files) {
    for (const nodes of batches(source)) {
      const uses = nodes.filter(node => ts.isIdentifier(node) && !ts.isImportSpecifier(node.parent) &&
        !ts.isExportSpecifier(node.parent) && !ts.isTypeNode(node.parent))
      if (!uses.length) continue
      const symbols = await project.checker.getSymbolAtLocation(uses)
      for (const [index, node] of uses.entries()) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? await project.checker.getShorthandAssignmentValueSymbol(node.parent) : symbols[index]
        if (!symbol) continue
        // const 对象仍可被改写。只对除了初始化和 JSX 展开外没有其他使用的绑定展开属性。
        if ((symbol.flags & SymbolFlags.BlockScopedVariable) && !ts.isJsxSpreadAttribute(node.parent) &&
          !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) escaped.add(symbol)
        // 参数可被重新赋值。留存脱离直接字段访问的使用处，仅对实际表单草稿核实。
        if ((symbol.flags & SymbolFlags.FunctionScopedVariable) && !indirect.has(symbol) &&
          !(ts.isParameterDeclaration(node.parent) && node.parent.name === node) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node &&
            node.parent.name.text === "fields" && ts.isPropertyAccessExpression(node.parent.parent) &&
            node.parent.parent.expression === node.parent)) indirect.set(symbol, node)
        const target = symbol.flags & SymbolFlags.Alias ? await project.checker.getAliasedSymbol(symbol) : symbol
        const read = increment(node)
        if (read) {
          const loop = await countedLoop(project, node, read, symbol)
          if (loop) iterations.add(loop)
        }
        if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node &&
          await isArrayCallback(project, target)) iterations.add(node.parent)
        if ((target.flags & SymbolFlags.ValueModule) && !ts.isNamespaceImport(node.parent) &&
          !ts.isPropertyAccessExpression(node.parent)) {
          check((await target.valueDeclaration?.resolve())?.getSourceFile().fileName !== sdk, node,
            "请通过本端 SDK 的具名导入或命名空间成员直接引用组件")
        }
        if ((target.flags & SymbolFlags.BlockScopedVariable) &&
          !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) {
          const refs = references.get(target) ?? []
          refs.push(node)
          references.set(target, refs)
        }
        if (target.name !== "page" && target.name !== "t" && target.name !== "navigate" &&
          target.name !== "useState" && !isControl(target.name)) continue
        const factory = await target.valueDeclaration?.resolve()
        if (!factory || !ts.isFunctionDeclaration(factory) || factory.getSourceFile().fileName !== sdk) continue
        if (target.name === "useState") {
          const use = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
          check(ts.isCallExpression(use.parent) && use.parent.expression === use &&
            !use.parent.questionDotToken, use, "请直接调用本端 useState")
          stateCalls.push(use.parent)
          continue
        }
        if (target.name === "navigate") {
          navigation.add(node)
          continue
        }
        if (isControl(target.name)) {
          const alias = checkControlUse(node)
          if (alias) aliases.add(alias)
          continue
        }
        const call = node.parent
        check(ts.isCallExpression(call) && call.expression === node, node, "请具名导入并直接调用 " + target.name)
        if (target.name === "t") {
          translations.push(call)
          continue
        }
        const { declaration, route, fn, site, render } = await checkPage(project, call, lifecycle)
        renders.push(...render)
        pageSites.push(site)
        owners.set(fn, owners.has(fn) ? undefined : site)
        if (!route) continue
        const previous = paths.get(route.path.text)
        if (previous) throw new ApiError(location(route.path), "当前端的页面路径重复", "请为可寻址页面声明不同的路径。",
          [new ApiError(location(previous), "同一路径首次声明在此处").diagnostic])
        paths.set(route.path.text, route.path)
        pages.set(declaration, route)
      }
    }
  }
  // 别名可能在另一文件中先被引用。按绑定查所有用处，不能经别名绕过 JSX 的父子核对。
  for (const alias of aliases) {
    const symbol = await project.checker.getSymbolAtLocation(alias)
    check(symbol, alias, "无法确认组件别名")
    for (const use of references.get(symbol) ?? []) {
      const next = checkControlUse(use)
      if (next) aliases.add(next)
    }
  }
  const { navigations, calls } = await checkNavigations(project, navigation, references, owners, pages)
  return { pages, pageSites, navigations, calls, iterations, renders, lifecycle, stateCalls, owners, translations, escaped, indirect }
}
