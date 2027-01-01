import * as ts from "typescript/ast"
import { TypeFlags, SymbolFlags, type Project, type Symbol as Binding } from "typescript/async"
import { check, location, paths } from "./api/source.js"
import { call } from "./api/syntax.js"
import type { NavigationSite, PageSite } from "./facts.js"

type References = Map<Binding, ts.Node[]>

async function binding(project: Project, node: ts.Identifier) {
  const symbol = await project.checker.getSymbolAtLocation(node)
  return symbol && symbol.flags & SymbolFlags.Alias ? await project.checker.getAliasedSymbol(symbol) : symbol
}

function constBinding(node: ts.Node) {
  return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
    ts.isVariableDeclarationList(node.parent) && node.parent.flags & ts.NodeFlags.Const
}

// 结构类型可以隐去多余字段。沿实际对象逐个核对，不能只看实参的目标类型。
async function argumentsOf(project: Project, expression: ts.Expression, keys: readonly string[],
  uses: Set<ts.Node>, objects: Set<Binding>) {
  const params = new Map<string, NavigationSite["params"][number]>()
  const visited = new Set<ts.Node>()
  async function collect(node: ts.Expression) {
    while (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) ||
      ts.isAsExpression(node) && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) &&
      node.type.typeName.text === "const") node = node.expression
    if (ts.isIdentifier(node)) {
      const target = await binding(project, node)
      const decl = await target?.valueDeclaration?.resolve()
      check(target && decl && ts.isVariableDeclaration(decl) && constBinding(decl) && decl.initializer &&
        paths.has(decl.getSourceFile()) && !visited.has(decl), node, "无法定位原导航参数对象")
      uses.add(node)
      objects.add(target)
      visited.add(decl)
      await collect(decl.initializer)
      return
    }
    check(ts.isObjectLiteralExpression(node), node, "请使用可核实原字段的导航参数对象")
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        await collect(property.expression)
        continue
      }
      check((ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)), property, "请直接声明导航参数")
      const name = property.name.text
      check(keys.includes(name) && !params.has(name), property.name, "导航参数重复或不属于目标页面")
      const value = ts.isPropertyAssignment(property) ? property.initializer : property.name
      const type = await project.checker.getTypeAtLocation(value)
      check(!(type.flags & (TypeFlags.Any | TypeFlags.Never)) &&
        await project.checker.isTypeAssignableTo(type, await project.checker.getStringType()), value, "导航参数须为字符串")
      params.set(name, { name, span: location(property), valueSpan: location(value) })
    }
  }
  await collect(expression)
  check(params.size === keys.length, expression, "缺少目标页面要求的参数")
  return [...params.values()]
}

export async function checkNavigations(project: Project, navigation: Set<ts.Node>, references: References,
  owners: Map<ts.Node, PageSite | undefined>, pages: Map<ts.Node, { site: NonNullable<PageSite["route"]> }>) {
  const navigations: NavigationSite[] = []
  const calls = new Set<ts.Node>()
  const uses = new Set<ts.Node>()
  const objects = new Set<Binding>()
  for (const node of navigation) {
    const use = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
    const parent = use.parent
    if (ts.isVariableDeclaration(parent) && constBinding(parent) && parent.initializer === use) {
      const alias = await project.checker.getSymbolAtLocation(parent.name)
      check(alias, parent, "无法确认导航函数别名")
      for (const ref of references.get(alias) ?? []) navigation.add(ref)
      continue
    }
    check(ts.isCallExpression(parent) && parent.expression === use, use, "请直接调用本端导航函数")
    const [route, args] = call(parent).arguments
    check(route && ts.isPropertyAccessExpression(route) && !route.questionDotToken &&
      ts.isIdentifier(route.expression) && route.name.text === "route", route ?? parent, "请直接引用目标页面的 route")
    const declaration = await (await binding(project, route.expression))?.valueDeclaration?.resolve()
    const target = declaration && pages.get(declaration)
    check(target && ts.isVariableDeclaration(declaration), route, "导航目标须为本端可寻址页面")
    const keys = target.site.params.map(p => p.name)
    check(parent.arguments.length === (keys.length ? 2 : 1), parent, "请按目标路由提供参数")
    const params = args ? await argumentsOf(project, args, keys, uses, objects) : []
    let owner
    let deferred = false
    for (let cursor: ts.Node | undefined = parent; cursor; cursor = cursor.parent) {
      if (owners.has(cursor)) {
        check(deferred, parent, "请在动作或生命周期回调中导航，不能在 setup 求值时直接跳转")
        owner = owners.get(cursor)
        break
      }
      if (ts.isFunctionLike(cursor)) deferred = true
    }
    calls.add(parent)
    navigations.push({ span: location(parent), routeSpan: location(route), target: location(declaration.name),
      ...(owner && { source: owner.declaration }), params })
  }
  for (const object of objects) {
    for (const ref of references.get(object) ?? []) {
      check(uses.has(ref), ref, "导航参数对象有其他未核实的使用，无法确定实际字段")
    }
  }
  return { navigations, calls }
}
