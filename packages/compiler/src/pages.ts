import * as ts from "typescript/ast"
import { SymbolFlags, type Project, type Symbol as Binding } from "typescript/async"
import { ApiError, check, location, paths as sourcePaths } from "./api/source.js"
import { unwrap } from "./literals.js"
import { object } from "./api/syntax.js"
import { checkControlUse, componentFile, isControl, type ControlFiles } from "./components.js"
import type { PageSite } from "./facts.js"
import { checkNavigations } from "./navigation.js"
import { collectIterations, standardStatic } from "./iterations.js"
import { collectTimeArguments, type TimeArgument } from "./time.js"
import { ProjectFiles, batches, iterationBinding, memberName, ungroup, wrapped } from "./symbols.js"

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

async function checkSetup(project: Project, property: ts.ObjectLiteralElementLike, lifecycle: Set<ts.Node>) {
  let fn: ts.Node | undefined = property
  if (ts.isPropertyAssignment(property)) fn = property.initializer
  if (ts.isShorthandPropertyAssignment(property)) fn = property.name
  let setupReference: PageSite["setupReference"]
  if (ts.isIdentifier(fn)) {
    const span = location(fn)
    fn = await original(project, fn)
    if (fn && (ts.isFunctionDeclaration(fn) || ts.isVariableDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name) &&
      sourcePaths.has(fn.getSourceFile())) setupReference = { span, declaration: location(fn.name) }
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
        lifecycle.add(item)
        hooks.push({ name, span: location(item) })
      }
    }
  }
  if (ts.isBlock(fn.body)) collect(fn.body)
  else result(fn.body)
  return { fn, hooks, render, setupReference }
}

// 只认 setup 直接返回的唯一 render。其他钩子和分支可能改变首次展示或在动作后卸载页面。
export function directPages(renders: readonly ts.Node[], roots: ReadonlySet<ts.Node>,
  declaration: (statement: ts.Statement) => boolean) {
  const pages = new Map<ts.Node, ts.Node>()
  for (const render of renders) {
    const result = render.parent
    if (!ts.isObjectLiteralExpression(result) || result.properties.length !== 1 ||
      !ts.isReturnStatement(result.parent) || !ts.isBlock(result.parent.parent)) continue
    const block = result.parent.parent
    if (block.statements.some(s => s !== result.parent && !declaration(s))) continue
    const fn = ts.isPropertyAssignment(render) ? render.initializer : render
    if (!(ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn) || ts.isFunctionExpression(fn)) || !fn.body) continue
    let body = fn.body
    if (ts.isBlock(body)) {
      const [first, extra] = body.statements
      if (!first || extra || !ts.isReturnStatement(first) || !first.expression) continue
      body = first.expression
    }
    const root = unwrap(body)
    if (roots.has(root)) pages.set(block, root)
  }
  return pages
}

function routeFields<T>(value: ts.Node, kind: "params" | "result", field: (name: string, node: ts.PropertyAssignment) => T) {
  const entries = object(value)
  check(entries.size, value, kind === "result" ? "无结果路由请省略 result" : "无参路由请省略 params")
  return Array.from(entries, ([name, { node, value }]) => {
    check(ts.isPropertyAssignment(node) && ts.isStringLiteral(value) && value.text === "string", value,
      kind === "result" ? "路由结果须直接声明为 string" : "路由参数须直接声明为 string")
    const rawName = node.name.getText()
    return { ...field(name, node), ...(name !== rawName && { rawName }) }
  })
}

function checkRoute(route: ts.Expression) {
  const fields = object(route, ["path", "params", "result"])
  const path = fields.get("path")?.value
  check(path && ts.isStringLiteral(path) && path.text.startsWith("/"), path ?? route, "请直接声明以 / 开头的路由字符串")
  const params = fields.get("params")?.value
  const result = fields.get("result")?.value
  return { path, params, site: {
    span: location(route), pathSpan: location(path),
    params: params ? routeFields(params, "params", (name, node) => ({ name, span: location(node) })) : [],
    ...(result && { result: routeFields(result, "result", (name, node) =>
      ({ name, span: location(node), nameSpan: location(node.name) })) }),
  } }
}

async function checkPage(project: Project, call: ts.CallExpression, lifecycle: Set<ts.Node>) {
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
  const { fn, hooks, render, setupReference } = await checkSetup(project, setup, lifecycle)
  const parameter = fn.parameters[0]?.name
  const parameterBindings = []
  if (route?.params && parameter && ts.isObjectBindingPattern(parameter)) {
    for (const { propertyName, name, initializer } of parameter.elements) {
      if (!initializer && propertyName && ts.isIdentifier(propertyName) && name && ts.isIdentifier(name)) {
        parameterBindings.push({ keySpan: location(propertyName), bindingSpan: location(name) })
      }
    }
  }
  const site: PageSite = { declaration: location(declaration.name), span: location(call),
    setupSpan: location(fn), ...(setupReference && { setupReference }), hooks, ...(route && { route: route.site }),
    ...(parameterBindings.length && { parameterBindings }) }
  return { declaration, route, fn, site, render }
}

export function outer(value: ts.Node) {
  while (wrapped(value.parent) && value.parent.expression === value) value = value.parent
  return value
}

// 赋值和解构改绑后，不能再拿初始函数认定调用。
export function reassigned(value: ts.Node): boolean {
  value = outer(value)
  const parent = value.parent
  if (ts.isBinaryExpression(parent)) return parent.left === value && ts.isAssignmentOperator(parent.operatorToken.kind)
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === value
  if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent) ||
    ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent) ||
    ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)) return reassigned(parent)
  return ts.isDeleteExpression(parent)
}

// 收集本端 useState 第二项作为被调函数或实参的位置。只认未改绑的变量、元组下标和直写对象属性。
function collectSetters(calls: readonly ts.CallExpression[], names: ReadonlyMap<ts.Node, Binding>,
  uses: ReadonlyMap<Binding, ts.Node[]>, setters: Set<ts.Node>) {
  const pending = new Set<ts.Node>()
  function references(name: ts.Node) {
    const symbol = names.get(name)
    const refs = symbol && uses.get(symbol)
    return refs && !refs.some(reassigned) ? refs : []
  }
  function member(value: ts.Node, key: string, tuple = false) {
    const decl = value.parent
    if (!ts.isVariableDeclaration(decl) || decl.initializer !== value) return
    if (tuple && ts.isArrayBindingPattern(decl.name)) {
      const part = decl.name.elements[1]
      if (part && ts.isBindingElement(part) && part.name && !part.dotDotDotToken)
        for (const ref of references(part.name)) pending.add(ref)
      return
    }
    const selected: ts.Node[] = []
    for (const ref of references(decl.name)) {
      const use = outer(ref)
      const access = use.parent
      if (tuple && ts.isVariableDeclaration(access) && ts.isArrayBindingPattern(access.name)) {
        member(use, key, true)
        continue
      }
      if (!(ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) || access.expression !== use) return
      const name = memberName(access) ?? (ts.isElementAccessExpression(access) && ts.isNumericLiteral(access.argumentExpression)
        ? access.argumentExpression : undefined)
      if (!name) return
      if (name.text !== key) continue
      if (reassigned(access)) return
      selected.push(access)
    }
    for (const use of selected) pending.add(use)
  }
  for (const call of calls) member(call, "1", true)
  for (const ref of pending) {
    const use = outer(ref)
    const parent = use.parent
    if (ts.isCallExpression(parent)) setters.add(use)
    if (ts.isVariableDeclaration(parent) && parent.initializer === use && ts.isIdentifier(parent.name))
      for (const alias of references(parent.name)) pending.add(alias)
    if ((ts.isPropertyAssignment(parent) && parent.initializer === use || ts.isShorthandPropertyAssignment(parent)) &&
      (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name)) && ts.isObjectLiteralExpression(parent.parent) &&
      parent.parent.properties.every(p => !ts.isSpreadAssignment(p) && !ts.isComputedPropertyName(p.name)))
      member(outer(parent.parent), parent.name.text)
  }
}

export async function checkClientCalls(project: Project, sdk: string, files: Iterable<ts.SourceFile>,
  entries?: ControlFiles, resolved = new ProjectFiles(project.checker)) {
  const escaped = new Set<Binding>()
  const indirect = new Map<Binding, ts.Node>()
  const aliases = new Set<ts.Identifier>()
  const references = new Map<Binding, ts.Node[]>()
  const jsxValues = new Map<ts.Identifier, Binding>()
  const constants = new Map<ts.VariableDeclaration, Binding>()
  const translations: ts.CallExpression[] = []
  const pages = new Map<ts.Node, ReturnType<typeof checkRoute>>()
  const iterations = new Set<ts.Node>()
  const aggregates = new Set<ts.CallExpression>()
  const callbacks = new Map<ts.Node, ts.ParameterDeclaration>()
  // 多个页面可共用一个 setup。每页保留自己的钩子，求值只按原节点检查一次。
  const lifecycle = new Set<ts.Node>()
  const renders: ts.Node[] = []
  const pageSites: PageSite[] = []
  const owners = new Map<ts.Node, PageSite | undefined>()
  const stateCalls: ts.CallExpression[] = []
  const timeArguments: TimeArgument[] = []
  const parseBindings = new Map<ts.Identifier, { symbol: Binding; target: Binding }>()
  const setters = new Set<ts.Node>()
  const navigation = new Map<ts.Node, "navigate" | "finishRoute">()
  const paths = new Map<string, ts.StringLiteral>()
  for (const source of files) {
    // 收齐本文件的分批绑定再核对计数和回调，不为每处调用重查符号。
    const firstState = stateCalls.length
    const bindings = new Map<ts.Node, Binding>()
    const comparisons = new Map<ts.Expression, Binding>()
    for (const nodes of batches(source)) {
      const uses = nodes.filter(node => (ts.isIdentifier(node) || ts.isStringLiteral(node)) && !ts.isImportSpecifier(node.parent) &&
        !ts.isExportSpecifier(node.parent) && !ts.isTypeNode(node.parent))
      if (!uses.length) continue
      const symbols = await project.checker.getSymbolAtLocation(uses)
      for (const [index, node] of uses.entries()) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? await project.checker.getShorthandAssignmentValueSymbol(node.parent) : symbols[index]
        if (!symbol) continue
        if (symbol.name === "all" && memberName(node.parent) === node) {
          const target = outer(node.parent)
          const call = target.parent
          if (ts.isCallExpression(call) && call.expression === target && call.arguments.length === 1 &&
            ts.isArrayLiteralExpression(unwrap(call.arguments[0]!)) &&
            await standardStatic(project, bindings, node.parent, symbol, "Promise")) aggregates.add(call)
        }
        if (symbol.name === "compare" && (ts.isPropertyAccessExpression(node.parent) ||
          ts.isElementAccessExpression(node.parent)) && memberName(node.parent) === node) {
          const target = outer(node.parent)
          const call = target.parent
          if (ts.isCallExpression(call) && call.expression === target && call.arguments.length === 1) {
            comparisons.set(node.parent.expression, symbol)
            comparisons.set(call.arguments[0]!, symbol)
          }
        }
        if (iterationBinding(node, symbol)) bindings.set(node, symbol)
        if (!ts.isIdentifier(node)) continue
        // const 对象仍可被改写。只对除了初始化和 JSX 展开外没有其他使用的绑定展开属性。
        if ((symbol.flags & SymbolFlags.BlockScopedVariable) && !ts.isJsxSpreadAttribute(node.parent) &&
          !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) escaped.add(symbol)
        // 参数可被重新赋值。留存脱离直接字段访问的使用处，仅对实际表单草稿核实。
        if ((symbol.flags & SymbolFlags.FunctionScopedVariable) && !indirect.has(symbol) &&
          !(ts.isParameterDeclaration(node.parent) && node.parent.name === node) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node &&
            node.parent.name.text === "fields" && ts.isPropertyAccessExpression(node.parent.parent) &&
            node.parent.parent.expression === node.parent)) indirect.set(symbol, node)
        const target = symbol.flags & SymbolFlags.Alias ? await resolved.original(symbol) : symbol
        // 按钮形参和各处显式实参共用同次解析的原绑定。
        if (ts.isJsxExpression(node.parent) && ts.isJsxAttribute(node.parent.parent)) jsxValues.set(node, target)
        if (ts.isVariableDeclaration(node.parent) && node.parent.name === node &&
          ts.isVariableDeclarationList(node.parent.parent) && node.parent.parent.flags & ts.NodeFlags.Const)
          constants.set(node.parent, target)
        if (ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === "parse")
          parseBindings.set(node, { symbol, target })
        if ((target.flags & SymbolFlags.ValueModule) && !ts.isNamespaceImport(node.parent) &&
          !ts.isPropertyAccessExpression(node.parent)) {
          check((await target.valueDeclaration?.resolve())?.getSourceFile().fileName !== sdk, node,
            "请通过本端 SDK 的具名导入或命名空间成员直接引用组件")
        }
        // 本地具名处理器可能还绑定在独立的关闭入口上。沿同批真实符号保留这些使用处。
        if (((target.flags & (SymbolFlags.BlockScopedVariable | SymbolFlags.FunctionScopedVariable)) ||
          (target === symbol && target.flags & SymbolFlags.Function)) &&
          !((ts.isVariableDeclaration(node.parent) || ts.isParameterDeclaration(node.parent)) && node.parent.name === node)) {
          const refs = references.get(target) ?? []
          refs.push(node)
          references.set(target, refs)
        }
        if (target.name !== "page" && target.name !== "t" && target.name !== "navigate" && target.name !== "finishRoute" &&
          target.name !== "useState" && !isControl(target.name)) continue
        const factory = await target.valueDeclaration?.resolve()
        if (!factory || !ts.isFunctionDeclaration(factory) ||
          factory.getSourceFile().fileName !== componentFile(target.name, sdk, entries)) continue
        if (target.name === "useState") {
          const use = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
          check(ts.isCallExpression(use.parent) && use.parent.expression === use &&
            !use.parent.questionDotToken, use, "请直接调用本端 useState")
          stateCalls.push(use.parent)
          continue
        }
        if (target.name === "navigate" || target.name === "finishRoute") {
          navigation.set(node, target.name)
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
    await collectIterations(project, bindings, iterations, callbacks)
    if (comparisons.size) collectTimeArguments(comparisons, bindings, timeArguments)
    if (firstState < stateCalls.length) collectSetters(stateCalls.slice(firstState), bindings, references, setters)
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
  const { navigations, finishes, calls, waits } = await checkNavigations(project, navigation, constants, references, owners, pages)
  return { pages, pageSites, navigations, finishes, calls, waits, setters, iterations, aggregates, callbacks, renders,
    lifecycle: [...lifecycle], stateCalls, timeArguments, parseBindings, owners, translations, escaped, indirect, references, jsxValues }
}
