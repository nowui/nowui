import * as ts from "typescript/ast"
import { TypeFlags, type Project, type Symbol as Binding, type Type } from "typescript/async"
import { ApiError, check, location, paths } from "./api/source.js"
import { call } from "./api/syntax.js"
import { batchSize } from "./symbols.js"
import type { ClientFacts, NavigationSite, PageSite, SourceSpan } from "./facts.js"

type Inputs = {
  bindings: Map<ts.Node, ts.VariableDeclaration>
  values: Map<ts.Expression, string>
  uses: Set<ts.Node>
  objects: Set<ts.VariableDeclaration>
}

// 同一快照内按实参原位取类型。TS7 仅有逐对判定，已通过的同一类型不重复询问。
async function checkValues({ checker }: Project, values: Inputs["values"]) {
  if (!values.size) return
  const string = await checker.getStringType()
  const checked = new Set<Type>([string])
  const nodes = [...values.keys()]
  for (let i = 0; i < nodes.length; i += batchSize) {
    const batch = nodes.slice(i, i + batchSize)
    const types = await checker.getTypeAtLocation(batch)
    for (const [index, node] of batch.entries()) {
      const type = types[index]!
      if (checked.has(type)) continue
      check(!(type.flags & (TypeFlags.Any | TypeFlags.Never)) &&
        await checker.isTypeAssignableTo(type, string), node, values.get(node)! + "须为字符串")
      checked.add(type)
    }
  }
}

// 结构类型可以隐去多余字段。沿实际对象逐个核对，不能只看实参的目标类型。
function argumentsOf(input: Inputs, expression: ts.Expression, keys: readonly string[],
  refs: SourceSpan[], result = false) {
  const kind = result ? "导航结果" : "导航参数"
  const params = new Map<string, NavigationSite["params"][number]>()
  const visited = new Set<ts.VariableDeclaration>()
  function collect(node: ts.Expression) {
    for (;;) {
      while (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) ||
        ts.isAsExpression(node) && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) &&
        node.type.typeName.text === "const") node = node.expression
      if (!ts.isIdentifier(node)) break
      const decl = input.bindings.get(node)
      check(decl?.initializer && paths.has(decl.getSourceFile()) && !visited.has(decl),
        node, `无法定位原${kind}对象`)
      refs.push(location(node))
      input.uses.add(node)
      input.objects.add(decl)
      visited.add(decl)
      node = decl.initializer
    }
    check(ts.isObjectLiteralExpression(node), node, `请使用可核实原字段的${kind}对象`)
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        collect(property.expression)
        continue
      }
      check((ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)), property, `请直接声明${kind}`)
      const name = property.name.text
      check(keys.includes(name) && !params.has(name), property.name, result ? "结果字段重复或不属于当前页面" : "导航参数重复或不属于目标页面")
      const value = ts.isPropertyAssignment(property) ? property.initializer : property.name
      if (!input.values.has(value)) input.values.set(value, kind)
      params.set(name, { name, span: location(property), valueSpan: location(value) })
    }
  }
  collect(expression)
  check(params.size === keys.length, expression, result ? "缺少当前页面声明的结果字段" : "缺少目标页面要求的参数")
  return [...params.values()]
}

export async function checkNavigations(project: Project, navigation: Map<ts.Node, "navigate" | "finishRoute">,
  constants: Map<ts.VariableDeclaration, Binding>, references: Map<Binding, ts.Node[]>,
  owners: Map<ts.Node, PageSite | undefined>, pages: Map<ts.Node, { site: NonNullable<PageSite["route"]> }>) {
  const input: Inputs = { bindings: new Map(), values: new Map(), uses: new Set(), objects: new Set() }
  // 所有文件的具名常量和引用已经按本次符号配对，页面和实参都沿原绑定查找。
  if (navigation.size) for (const [decl, symbol] of constants) {
    for (const ref of references.get(symbol) ?? []) input.bindings.set(ref, decl)
  }
  const navigations: NavigationSite[] = []
  const finishes: NonNullable<ClientFacts["finishes"]>[number][] = []
  const calls = new Set<ts.Node>()
  const waits = new Map<ts.CallExpression, ts.AwaitExpression>()
  const aliases = new Map<ts.Node, ts.Node>()

  function collect(node: ts.Node, method: "navigate" | "finishRoute") {
    const use = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
    const parent = use.parent
    const alias = ts.isVariableDeclaration(parent) && parent.initializer === use && constants.get(parent)
    if (alias) {
      for (const ref of references.get(alias) ?? []) {
        aliases.set(ref, node)
        navigation.set(ref, method)
      }
      return
    }
    check(ts.isCallExpression(parent) && parent.expression === use, use, "请直接调用本端导航函数")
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
    // 只在具体调用处展开这一条链。SDK 直接导入没有工作区声明，不为其伪造引用。
    const refs: SourceSpan[] = []
    for (let ref = node; aliases.has(ref); ref = aliases.get(ref)!) refs.push(location(ref))
    if (method === "finishRoute") {
      const result = owner?.route?.result
      check(owner && result, parent, "finishRoute 须在声明了结果的本页动作中调用")
      const fields = argumentsOf(input, call(parent, 1).arguments[0]!, result.map(f => f.name), refs, true)
      finishes.push({ span: location(parent), source: owner.declaration, fields,
        ...(refs.length && { references: refs }) })
      return
    }
    const [route, args] = call(parent).arguments
    check(route && ts.isPropertyAccessExpression(route) && !route.questionDotToken &&
      ts.isIdentifier(route.expression) && route.name.text === "route", route ?? parent, "请直接引用目标页面的 route")
    const declaration = input.bindings.get(route.expression)
    const target = declaration && pages.get(declaration)
    check(declaration && target, route, "导航目标须为本端可寻址页面")
    const keys = target.site.params.map(p => p.name)
    check(parent.arguments.length === (keys.length ? 2 : 1), parent, "请按目标路由提供参数")
    const params = args ? argumentsOf(input, args, keys, refs) : []
    let awaitSpan
    if (target.site.result) {
      check(owner, parent, "请在可确定来源页面的动作中等待导航结果")
      let expression: ts.Expression = parent
      while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent
      check(ts.isAwaitExpression(expression.parent), parent, "目标页声明了结果，请用 await 等待本次导航")
      waits.set(parent, expression.parent)
      awaitSpan = location(expression.parent)
    }
    navigations.push({ span: location(parent), routeSpan: location(route), target: location(declaration.name),
      ...(refs.length && { references: refs }), ...(awaitSpan && { awaitSpan }),
      ...(owner && { source: owner.declaration }), params })
  }

  try {
    for (const [node, method] of navigation) collect(node, method)
  } catch (error) {
    // 前面已收集的实参仍须先查类型，不能让后来的结构错误抢先报出。
    if (error instanceof ApiError) await checkValues(project, input.values)
    throw error
  }
  await checkValues(project, input.values)
  for (const object of input.objects) {
    for (const ref of references.get(constants.get(object)!) ?? []) {
      check(input.uses.has(ref), ref, "导航参数对象有其他未核实的使用，无法确定实际字段")
    }
  }
  return { navigations, finishes, calls, waits }
}
