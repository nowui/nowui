import * as ts from "typescript/ast"
import { IndexKind, SymbolFlags, TypeFlags, type Project } from "typescript/async"
import { check, location, paths } from "./api/source.js"
import { onlyChild, type Element } from "./components.js"
import type { ListSite } from "./facts.js"
import { original } from "./pages.js"

export function listInput(element: Element) {
  check(ts.isJsxElement(element) && !element.openingElement.typeArguments, element,
    "请由列表集合直接推导行类型")
  let items: ts.Expression | undefined
  let key: ts.StringLiteral | undefined
  for (const attr of element.openingElement.attributes.properties) {
    check(ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name), attr, "列表须直接声明集合和行键")
    const value = attr.initializer
    if (attr.name.text === "items") {
      check(value && ts.isJsxExpression(value) && value.expression, attr, "请直接提供列表集合")
      items = value.expression
    } else if (attr.name.text === "rowKey") {
      check(value && ts.isStringLiteral(value) && value.text, attr, "rowKey 须直接写出行字段名")
      key = value
    }
  }
  check(items && key, element.openingElement, "列表必须声明 items 和 rowKey，组件 key 不能替代行键")
  const child = onlyChild(element)
  const fn = ts.isJsxExpression(child) && child.expression
  check(fn && ts.isArrowFunction(fn) && fn.parameters.length === 1, child, "请用单个行参数声明列表子函数")
  const row = fn.parameters[0]!
  check(ts.isIdentifier(row.name) && !row.type && !row.questionToken && !row.initializer && !row.dotDotDotToken,
    row, "行参数须由本集合推导，不能另行指定类型或下标")
  return { items, key, fn, parameter: row.name }
}

async function collection(project: Project, items: ts.Expression, states: ReadonlySet<ts.CallExpression>) {
  const seen = new Set<ts.Node>()
  const aliases = []
  let input = items
  while (ts.isIdentifier(input)) {
    const decl = await original(project, input)
    if (decl && ts.isBindingElement(decl)) {
      // 只承接本次已核实的 SDK 调用。解构跳项后，首个有名称的绑定未必是状态值。
      const pattern = decl.parent
      const variable = pattern.parent
      check(ts.isArrayBindingPattern(pattern) && pattern.elements[0] === decl && decl.name && ts.isIdentifier(decl.name) &&
        ts.isVariableDeclaration(variable) && !variable.type && ts.isVariableDeclarationList(variable.parent) &&
        variable.parent.flags & ts.NodeFlags.Const, input, "列表须直接使用状态的首个常量绑定")
      const call = variable.initializer
      check(call && ts.isCallExpression(call) && states.has(call) && call.typeArguments?.length === 1,
        input, "列表需要本端 useState 声明的显式行类型")
      const array = call.arguments[0]
      check(array && ts.isArrayLiteralExpression(array), array ?? call, "列表状态须用直接数组初始化")
      return { source: decl.name, array, aliases, state: call }
    }
    check(decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) &&
      ts.isVariableDeclarationList(decl.parent) && decl.parent.flags & ts.NodeFlags.Const &&
      paths.has(decl.getSourceFile()) && !seen.has(decl), input, "无法定位列表的原集合声明")
    seen.add(decl)
    if (!decl.initializer || ts.isArrayLiteralExpression(decl.initializer)) {
      return { source: decl.name, array: decl.initializer }
    }
    aliases.push({ declaration: location(decl.name), initializer: location(decl.initializer) })
    input = decl.initializer
  }
  check(ts.isArrayLiteralExpression(input), input, "请使用原集合或直接数组，不能通过断言收窄行类型")
  return { source: input, array: input }
}

async function checkKeyValue(project: Project, value: ts.Expression) {
  const seen = new Set<ts.Node>()
  while (!seen.has(value)) {
    seen.add(value)
    if (ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value)) {
      value = value.expression
      continue
    }
    check(!ts.isAssertionExpression(value) && !ts.isNonNullExpression(value),
      value, "不能用断言替代行键的原字符串类型")
    if (!ts.isIdentifier(value)) return
    const decl = await original(project, value)
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return
    value = decl.initializer
  }
}

// 同形对象推导出的行类型可能只指向首项，不能用它代替其他行的原键。
async function keySites(project: Project, array: ts.ArrayLiteralExpression, key: string) {
  const sites = []
  for (const item of array.elements) {
    check(ts.isObjectLiteralExpression(item), item, "请直接声明列表项")
    let site: ts.Identifier | ts.StringLiteral | undefined
    for (const prop of item.properties) {
      check(!ts.isSpreadAssignment(prop) && !ts.isComputedPropertyName(prop.name), prop, "无法核实展开或计算属性中的行键")
      if (!(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) || prop.name.text !== key) continue
      check(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop), prop, "请直接声明行键属性")
      await checkKeyValue(project, ts.isPropertyAssignment(prop) ? prop.initializer : prop.name)
      site = prop.name
    }
    check(site, item, "列表项缺少行键")
    sites.push(location(site))
  }
  return sites
}

export async function checkLists(project: Project, elements: readonly Element[], states: ReadonlySet<ts.CallExpression>) {
  const { checker } = project
  const lists: ListSite[] = []
  const bindings = new Map<ts.Node, ts.CallExpression>()
  for (const element of elements) {
    const { items, key, fn, parameter } = listInput(element)
    const { source, array, aliases, state } = await collection(project, items, states)
    if (state) bindings.set(element, state)
    const type = await checker.getTypeAtLocation(source)
    check(await checker.isArrayType(type), items, "列表需要可核实的数组类型")
    const row = await checker.getIndexTypeOfType(type, IndexKind.Number)
    check(row && !await checker.getIndexInfoOfType(row, IndexKind.String) &&
      !await checker.getIndexInfoOfType(row, IndexKind.Number), key, "不能从宽泛字典推导行键")
    const field = await checker.getPropertyOfType(row, key.text)
    const declaration = await field?.declarations[0]?.resolve()
    if (ts.isBindingElement(source.parent)) {
      // 状态只记录本工程行类型的字段来源。安装包的字符串类型不能证明原模型的键身份。
      check(declaration && ts.isPropertySignatureDeclaration(declaration) && paths.has(declaration.getSourceFile()),
        key, "列表状态需要工程内显式声明的行键字段")
    }
    check(field && !(field.flags & SymbolFlags.Optional) && field.declarations.length === 1 &&
      declaration && paths.has(declaration.getSourceFile()) && (ts.isPropertySignatureDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration) || ts.isShorthandPropertyAssignment(declaration)) &&
      (ts.isIdentifier(declaration.name) || ts.isStringLiteral(declaration.name)) && declaration.name.text === key.text,
      key, "无法确认本集合行键的必填原字段")
    const value = await checker.getTypeOfSymbolAtLocation(field, source)
    check(!(value.flags & (TypeFlags.Any | TypeFlags.Never)) &&
      await checker.isTypeAssignableTo(value, await checker.getStringType()), key, "行键必须是非空类型的字符串字段")
    const view = await checker.getTypeAtLocation(parameter)
    const projected = await checker.getPropertyOfType(view, key.text)
    check(projected?.declarations.length === 1 && await projected.declarations[0]!.resolve() === declaration,
      parameter, "行参数的键须来自本集合的原字段")
    const sites = array && await keySites(project, array, key.text)
    const declarations = ts.isPropertySignatureDeclaration(declaration) ? [location(declaration.name)] : sites
    check(declarations?.length, key, "无法核实行键声明位置")
    lists.push({ span: location(element), itemsSpan: location(items), sourceSpan: location(source),
      ...(aliases?.length && { aliases }), rowKey: key.text, keySpan: location(key), declarations,
      callbackSpan: location(fn), rowSpan: location(parameter) })
  }
  return { lists, bindings }
}
