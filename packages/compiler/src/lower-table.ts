import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import type { TableSite } from "./facts.js"
import { fields, fixedArray } from "./lower-list.js"
import { children } from "./lower-navigation.js"
import { tableInput } from "./tables.js"

export async function lowerTable(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[], site: TableSite) {
  const [table, extra] = children(root)
  check(table && (ts.isJsxSelfClosingElement(table) || ts.isJsxElement(table)) && !extra,
    extra ?? table ?? root, "只支持 Page 内单个只读表格")
  const open = ts.isJsxElement(table) ? table.openingElement : table
  const child = ts.isJsxElement(table) ? children(table)[0] : undefined
  check(!child, child ?? table, "只读表格不能跳过子项")
  for (const attr of open.attributes.properties) {
    check(ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) && ["items", "rowKey", "columns"].includes(attr.name.text),
      attr, "只读表格只支持集合、行键和列")
  }
  const { items, columns, key } = tableInput(table)
  const array = await fixedArray(project, items, prefix)
  const { itemsSpan, sourceSpan, rowKey, keySpan, columnsSpan } = site
  check(rowKey !== "__proto__", key, "需要直接声明的行键")
  check(array.elements.length, array, "只读表格需要非空的固定数组")
  // 页身份、Page、Table、各列表头、每行及其单元格共用一页预算。
  const limit = Math.floor((512 - 3 - columns.length) / (1 + columns.length))
  check(array.elements.length <= limit, array.elements[limit] ?? table, "表格页面节点总数超过 512")
  let bytes = 0
  function value(node: ts.StringLiteral) {
    bytes += Buffer.byteLength(node.text)
    check(bytes <= 49_152, node, "表格行键、标题和正文合计超过 49152 个 UTF-8 字节")
    return node.text
  }
  const headers = columns.map(({ span, key, title }) => ({
    span, colKey: key.text, colKeySpan: location(key), title: value(title), titleSpan: location(title)
  }))
  const rows = array.elements.map(item => {
    // 未选字段也须是静态原文，不能漏过求值。只有实际展示的原列进入单元格。
    const row = new Map(fields(item).map(f => [f.name.text, f]))
    const key = row.get(rowKey)
    check(key, item, "表格项缺少行键")
    return { span: location(item), key: value(key.value), keyFieldSpan: location(key.name), keySpan: location(key.value),
      cells: headers.map(({ colKey }) => {
        const cell = row.get(colKey)
        check(cell, item, "表格项缺少展示列")
        return { field: colKey, fieldSpan: location(cell.name), text: value(cell.value), textSpan: location(cell.value) }
      }) }
  })
  return { table, itemsSpan, sourceSpan, arraySpan: location(array), rowKey, keySpan, columnsSpan, columns: headers, rows }
}
