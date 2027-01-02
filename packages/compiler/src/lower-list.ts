import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import type { ListSite, TreeSite } from "./facts.js"
import { listInput } from "./lists.js"
import { children } from "./lower-navigation.js"
import { original } from "./pages.js"

function only(parent: ts.JsxElement) {
  const [first, extra] = children(parent)
  check(first && !extra, extra ?? parent, "只读列表每层只支持一个直接子项")
  return first
}

export function fields(item: ts.Expression) {
  check(ts.isObjectLiteralExpression(item), item, "请直接声明固定集合的行字段")
  return item.properties.map(prop => {
    check(ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)),
      prop, "请直接声明列名和字符串值")
    const value = prop.initializer
    check(ts.isStringLiteral(value) && value.text.isWellFormed(), value, "固定集合仅支持有效的字符串字面量")
    return { name: prop.name, value }
  })
}

// 页身份、Page 和 List 各计一个节点，每项展开一个 Text。按解码后的原值逐项计量。
export function lowerRows(array: ts.ArrayLiteralExpression, site: ListSite, field: string,
  budget = { nodes: 3, bytes: 0 }) {
  check(array.elements.length, array, "只读列表需要非空的固定数组")
  const available = 512 - budget.nodes
  check(array.elements.length <= available, array.elements[available] ?? array,
    available === 509 ? "列表超过 509 行，页面节点总数超过 512" : "列表页面节点总数超过 512")
  budget.nodes += array.elements.length
  return array.elements.map(item => {
    const columns = fields(item)
    check(columns.length === 2, item, "每项须直接声明行键和正文两列")
    const key = columns.find(c => c.name.text === site.rowKey)
    const text = columns.find(c => c.name.text === field)
    check(key && text, item, "每项须包含本次行键和正文的原列")
    for (const { value } of columns) {
      budget.bytes += Buffer.byteLength(value.text)
      check(budget.bytes <= 49_152, value, "列表行键和正文合计超过 49152 个 UTF-8 字节")
    }
    const keySpan = location(key.value)
    return { span: location(item), key: key.value.text, keyFieldSpan: location(key.name), keySpan,
      text: text.value.text, textFieldSpan: location(text.name), textSpan: location(text.value) }
  })
}

export function fixedAttributes(element: ts.JsxElement, names: string[], message: string) {
  const remaining = new Set(names)
  for (const attr of element.openingElement.attributes.properties) {
    check(ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) && remaining.delete(attr.name.text), attr, message)
  }
  check(!remaining.size, element.openingElement, message)
}

export async function rowRead(project: Project, root: ts.JsxElement, site: ListSite | TreeSite) {
  const list = only(root)
  check(ts.isJsxElement(list), list, "childrenKey" in site ? "请在 Page 中直接声明 Tree" : "请在 Page 中直接声明 List")
  if (!("childrenKey" in site)) fixedAttributes(list, ["items", "rowKey"], "固定列表只支持集合和行键")
  const { items, fn, key } = listInput(list)
  const child = only(list)
  check(ts.isJsxExpression(child) && child.expression === fn && !fn.modifiers?.length && ts.isJsxElement(fn.body),
    child, "列表须由同步行函数直接返回文本")
  const text = fn.body
  const value = only(text)
  check(ts.isJsxExpression(value) && value.expression && ts.isPropertyAccessExpression(value.expression),
    value, "请直接读取当前行的正文列")
  const read = value.expression
  check(!read.questionDotToken && ts.isIdentifier(read.expression) && ts.isIdentifier(read.name) &&
    await original(project, read.expression) === fn.parameters[0], read, "只支持当前行参数的直接读取")
  const textField = read.name.text
  check(textField !== site.rowKey && textField !== "__proto__" && site.rowKey !== "__proto__",
    read.name, "请使用独立的行键和正文列")
  return { list, text, items, textField, key, column: read.name,
    access: { expressionSpan: location(read), receiverSpan: location(read.expression), fieldSpan: location(read.name) } }
}

export async function fixedSource(project: Project, items: ts.Expression, prefix: readonly ts.Statement[]) {
  const [statement, extra] = prefix
  if (!ts.isIdentifier(items)) {
    check(!statement, statement ?? items, "固定集合不能跳过额外语句")
    return { expression: items }
  }
  check(statement && ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const &&
    statement.declarationList.declarations.length === 1, statement ?? items, "请在 setup 中直接声明一个常量数组")
  check(!extra, extra ?? statement, "固定集合不能跳过额外的声明或操作")
  const decl = statement.declarationList.declarations[0]!
  check(decl.initializer && ts.isIdentifier(decl.name) && await original(project, items) === decl,
    items, "固定集合须直接使用本次声明的数组")
  return { expression: decl.initializer, binding: decl.name }
}

export async function fixedArray(project: Project, items: ts.Expression, prefix: readonly ts.Statement[]) {
  const { expression: array } = await fixedSource(project, items, prefix)
  check(ts.isArrayLiteralExpression(array), array, "只支持直接声明的固定数组")
  return array
}

export async function lowerList(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[], site: ListSite) {
  const { list, text, items, textField, access } = await rowRead(project, root, site)
  const array = await fixedArray(project, items, prefix)
  const { itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan } = site
  return { list, text, itemsSpan, sourceSpan, arraySpan: location(array), rowKey, keySpan, callbackSpan, rowSpan,
    textField, access,
    rows: lowerRows(array, site, textField) }
}
