import * as ts from "typescript/ast"
import { IndexKind, SymbolFlags, TypeFlags, type Project } from "typescript/async"
import { ApiError, check, location, paths } from "./api/source.js"
import { onlyChild, type Element } from "./components.js"
import type { ListSite, SourceSpan } from "./facts.js"
import { original } from "./pages.js"

export function collectionInput(element: Element) {
  const open = ts.isJsxElement(element) ? element.openingElement : element
  check(!open.typeArguments, element, "请由列表集合直接推导行类型")
  let items: ts.Expression | undefined
  let key: ts.StringLiteral | undefined
  for (const attr of open.attributes.properties) {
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
  check(items && key, open, "列表必须声明 items 和 rowKey，组件 key 不能替代行键")
  return { items, key, open }
}

export function listInput(element: Element) {
  check(ts.isJsxElement(element), element, "请用单个行参数声明列表子函数")
  const { items, key, open } = collectionInput(element)
  const child = onlyChild(element)
  const fn = ts.isJsxExpression(child) && child.expression
  check(fn && ts.isArrowFunction(fn) && fn.parameters.length === 1, child, "请用单个行参数声明列表子函数")
  const row = fn.parameters[0]!
  check(ts.isIdentifier(row.name) && !row.type && !row.questionToken && !row.initializer && !row.dotDotDotToken,
    row, "行参数须由本集合推导，不能另行指定类型或下标")
  return { items, key, open, fn, parameter: row.name }
}

async function collection(project: Project, items: ts.Expression, states?: ReadonlySet<ts.CallExpression>) {
  const seen = new Set<ts.Node>()
  const aliases = []
  let input = items
  while (ts.isIdentifier(input)) {
    const decl = await original(project, input)
    if (decl && ts.isBindingElement(decl)) {
      check(states, input, "固定树需要直接数组或其常量绑定")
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
      return { source: decl.name, array: decl.initializer, aliases }
    }
    aliases.push({ declaration: location(decl.name), initializer: location(decl.initializer) })
    input = decl.initializer
  }
  check(ts.isArrayLiteralExpression(input), input, "请使用原集合或直接数组，不能通过断言收窄行类型")
  return { source: input, array: input }
}

export function literalKey(value: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral, keys: Map<string, SourceSpan>) {
  check(value.text.length, value, "行键不能为空")
  const span = location(value)
  const prior = keys.get(value.text)
  if (prior) throw new ApiError(span, "行键重复", "请为每项提供不同的行键",
    [new ApiError(prior, "首次声明于此").diagnostic])
  keys.set(value.text, span)
  return span
}

async function checkFieldValue(project: Project, value: ts.Expression, keys?: Map<string, SourceSpan>) {
  const seen = new Set<ts.Node>()
  let direct = true
  while (!seen.has(value)) {
    seen.add(value)
    if (ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value)) {
      value = value.expression
      continue
    }
    check(!ts.isAssertionExpression(value) && !ts.isNonNullExpression(value),
      value, keys ? "不能用断言替代行键的原字符串类型" : "不能用断言替代列的原字符串类型")
    // 只比较行内直接给出的字符串，按解码值判重。变量的初值不能证明读取时的键值。
    if (keys && direct && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value))) {
      literalKey(value, keys)
    }
    if (!ts.isIdentifier(value)) return
    const decl = await original(project, value)
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return
    direct = false
    value = decl.initializer
  }
}

// TS 推导的同形行可能只指向第一项。只扫描一次对象数组，保留每项实际字段的原位置。
async function fieldSites(project: Project, array: ts.ArrayLiteralExpression, key: string,
  sites: Map<string, SourceSpan[]>) {
  const keys = new Map<string, SourceSpan>()
  for (const [index, item] of array.elements.entries()) {
    check(ts.isObjectLiteralExpression(item), item, "请直接声明列表项")
    for (const prop of item.properties) {
      check(!ts.isSpreadAssignment(prop) && !ts.isComputedPropertyName(prop.name), prop, "无法核实展开或计算属性中的行键")
      if (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) continue
      const field = sites.get(prop.name.text)
      if (!field) continue
      check(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop), prop,
        prop.name.text === key ? "请直接声明行键属性" : "请直接声明集合字段")
      await checkFieldValue(project, ts.isPropertyAssignment(prop) ? prop.initializer : prop.name,
        prop.name.text === key ? keys : undefined)
      field.push(location(prop.name))
    }
    for (const [name, spans] of sites) {
      check(spans.length === index + 1, item, name === key ? "列表项缺少行键" : "表格项缺少展示列")
    }
  }
}

export async function collectionSource(project: Project, items: ts.Expression, key: ts.StringLiteral,
  states?: ReadonlySet<ts.CallExpression>) {
  const { source, array, aliases, state } = await collection(project, items, states)
  const { checker } = project
  const type = await checker.getTypeAtLocation(source)
  check(await checker.isArrayType(type), items, "列表需要可核实的数组类型")
  const row = await checker.getIndexTypeOfType(type, IndexKind.Number)
  check(row && !await checker.getIndexInfoOfType(row, IndexKind.String) &&
    !await checker.getIndexInfoOfType(row, IndexKind.Number), key, "不能从宽泛字典推导行键")

  const fieldOf = async (name: ts.StringLiteral | ts.Identifier) => {
    const field = await checker.getPropertyOfType(row, name.text)
    const declaration = await field?.declarations[0]?.resolve()
    if (ts.isBindingElement(source.parent)) {
      // 状态只记录本工程行类型的字段来源。安装包的字符串类型不能证明原模型的键身份。
      check(declaration && ts.isPropertySignatureDeclaration(declaration) && paths.has(declaration.getSourceFile()),
        name, name === key ? "列表状态需要工程内显式声明的行键字段" : "列须来自工程内显式声明的行类型")
    }
    check(field && !(field.flags & SymbolFlags.Optional) && field.declarations.length === 1 &&
      declaration && paths.has(declaration.getSourceFile()) && (ts.isPropertySignatureDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration) || ts.isShorthandPropertyAssignment(declaration)) &&
      (ts.isIdentifier(declaration.name) || ts.isStringLiteral(declaration.name)) && declaration.name.text === name.text,
      name, name === key ? "无法确认本集合行键的必填原字段" : "无法确认本集合列的必填原字段")
    return { declaration, value: await checker.getTypeOfSymbolAtLocation(field, source) }
  }
  async function stringField(name: ts.StringLiteral | ts.Identifier) {
    const { declaration, value } = await fieldOf(name)
    check(!(value.flags & (TypeFlags.Any | TypeFlags.Never)) &&
      await checker.isTypeAssignableTo(value, await checker.getStringType()),
      name, name === key ? "行键必须是非空类型的字符串字段" : "列须读取必填字符串字段")
    return declaration
  }
  const site = { itemsSpan: location(items), sourceSpan: location(source),
    ...(aliases?.length && { aliases }), rowKey: key.text, keySpan: location(key) }
  return { site, source, state, array, row, fieldOf, stringField }
}

export async function checkCollection(project: Project, items: ts.Expression, key: ts.StringLiteral,
  states: ReadonlySet<ts.CallExpression>, columns: readonly ts.StringLiteral[] = []) {
  const { array, state, site, stringField } = await collectionSource(project, items, key, states)
  const fields = [key, ...columns.filter(c => c.text !== key.text)]
  const sites = new Map<string, SourceSpan[]>()
  for (const name of fields) sites.set(name.text, [])
  if (array) await fieldSites(project, array, key.text, sites)
  let keyDeclaration: ts.Node | undefined
  for (const name of fields) {
    const declaration = await stringField(name)
    if (name === key) keyDeclaration = declaration
    if (ts.isPropertySignatureDeclaration(declaration)) sites.set(name.text, [location(declaration.name)])
    check(sites.get(name.text)?.length, name, name === key ? "无法核实行键声明位置" : "无法核实列声明位置")
  }
  return { site: { ...site, declarations: sites.get(key.text)! }, sites, state, keyDeclaration }
}

export async function checkRowParameter(project: Project, parameter: ts.Identifier,
  fields: readonly [ts.StringLiteral, ts.Node | undefined][]) {
  const view = await project.checker.getTypeAtLocation(parameter)
  for (const [name, declaration] of fields) {
    const projected = await project.checker.getPropertyOfType(view, name.text)
    check(declaration && projected?.declarations.length === 1 && await projected.declarations[0]!.resolve() === declaration,
      parameter, fields.length === 1 ? "行参数的键须来自本集合的原字段" : "行参数的字段须来自本集合的原声明")
  }
}

export async function checkLists(project: Project, elements: readonly Element[], states: ReadonlySet<ts.CallExpression>) {
  const lists: ListSite[] = []
  const bindings = new Map<ts.Node, ts.CallExpression>()
  for (const element of elements) {
    const { items, key, fn, parameter } = listInput(element)
    const { site, state, keyDeclaration } = await checkCollection(project, items, key, states)
    if (state) bindings.set(element, state)
    await checkRowParameter(project, parameter, [[key, keyDeclaration]])
    lists.push({ span: location(element), ...site, callbackSpan: location(fn), rowSpan: location(parameter) })
  }
  return { lists, bindings }
}
