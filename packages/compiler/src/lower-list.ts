import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import type { ListSite, SourceSpan } from "./facts.js"
import { listInput } from "./lists.js"
import { children } from "./lower-navigation.js"
import { original } from "./pages.js"

function only(parent: ts.JsxElement) {
  const [first, extra] = children(parent)
  check(first && !extra, extra ?? parent, "只读列表每层只支持一个直接子项")
  return first
}

function fields(item: ts.Expression) {
  check(ts.isObjectLiteralExpression(item) && item.properties.length === 2, item, "每项须直接声明行键和正文两列")
  return item.properties.map(prop => {
    check(ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)),
      prop, "请直接声明列名和字符串值")
    const value = prop.initializer
    check(ts.isStringLiteral(value) && value.text.isWellFormed(), value, "只读列表仅支持有效的字符串字面量")
    return { name: prop.name, value }
  })
}

// 页身份、Page 和 List 各计一个节点，每项展开一个 Text。按解码后的原值逐项计量。
function lowerRows(array: ts.ArrayLiteralExpression, site: ListSite, field: string) {
  const seen = new Map<string, SourceSpan>()
  let bytes = 0
  check(array.elements.length, array, "只读列表需要非空的固定数组")
  check(array.elements.length <= 509, array.elements[509] ?? array, "列表超过 509 行，页面节点总数超过 512")
  return array.elements.map(item => {
    const columns = fields(item)
    const key = columns.find(c => c.name.text === site.rowKey)
    const text = columns.find(c => c.name.text === field)
    check(key && text, item, "每项须包含本次行键和正文的原列")
    check(key.value.text.length, key.value, "行键不能为空")
    for (const { value } of columns) {
      bytes += Buffer.byteLength(value.text)
      check(bytes <= 49_152, value, "列表行键和正文合计超过 49152 个 UTF-8 字节")
    }
    // 字符串按实际值判等，不能按字面拼写、显示正文或数组下标判等。
    const prior = seen.get(key.value.text)
    if (prior) throw new ApiError(location(key.value), "行键重复", "请为每项提供不同的行键",
      [new ApiError(prior, "首次声明于此").diagnostic])
    const keySpan = location(key.value)
    seen.set(key.value.text, keySpan)
    return { span: location(item), key: key.value.text, keyFieldSpan: location(key.name), keySpan,
      text: text.value.text, textFieldSpan: location(text.name), textSpan: location(text.value) }
  })
}

export async function rowRead(project: Project, root: ts.JsxElement, site: ListSite) {
  const list = only(root)
  check(ts.isJsxElement(list), list, "请在 Page 中直接声明 List")
  const attrs = list.openingElement.attributes.properties
  check(attrs.length === 2, attrs[2] ?? list, "固定列表只支持集合和行键")
  const { items, fn } = listInput(list)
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
  return { list, text, items, textField,
    access: { expressionSpan: location(read), receiverSpan: location(read.expression), fieldSpan: location(read.name) } }
}

export async function lowerList(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[], site: ListSite) {
  const { list, text, items, textField, access } = await rowRead(project, root, site)
  let array = items
  if (ts.isIdentifier(array)) {
    const [statement, extra] = prefix
    check(statement && ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const &&
      statement.declarationList.declarations.length === 1, statement ?? array, "请在 setup 中直接声明一个常量数组")
    check(!extra, extra ?? statement, "列表不能跳过额外的声明或操作")
    const decl = statement.declarationList.declarations[0]!
    check(decl.initializer && await original(project, array) === decl, array, "列表须直接使用本次声明的数组")
    array = decl.initializer
  } else check(!prefix.length, prefix[0] ?? array, "列表不能跳过额外语句")
  check(ts.isArrayLiteralExpression(array), array, "只支持直接声明的固定数组")

  const { itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan } = site
  return { list, text, itemsSpan, sourceSpan, arraySpan: location(array), rowKey, keySpan, callbackSpan, rowSpan,
    textField, access,
    rows: lowerRows(array, site, textField) }
}
