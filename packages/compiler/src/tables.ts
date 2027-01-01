import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { hasLabel, type Element } from "./components.js"
import type { TableSite } from "./facts.js"
import { checkCollection, collectionInput } from "./lists.js"

function column(item: ts.Expression) {
  check(ts.isObjectLiteralExpression(item), item, "请直接声明表格列")
  let key: ts.StringLiteral | undefined
  let title: ts.StringLiteral | undefined
  for (const prop of item.properties) {
    check(ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)),
      prop, "表格列须直接声明 colKey 和 title")
    const value = prop.initializer
    check(ts.isStringLiteral(value) && value.text.isWellFormed(), value, "请直接写出列名和标题字符串")
    if (prop.name.text === "colKey") {
      check(!key && value.text && value.text !== "__proto__", value, "请指定一个有效的列字段名")
      key = value
    } else {
      check(prop.name.text === "title" && !title, prop, "表格列只支持 colKey 和 title")
      check(hasLabel(value.text), value, "列标题不能为空白")
      title = value
    }
  }
  check(key && title, item, "表格列须有 colKey 和 title")
  return { span: location(item), key, title }
}

export function tableInput(element: Element) {
  const { items, key, open } = collectionInput(element)
  const attr = open.attributes.properties.find(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === "columns")
  const init = attr && ts.isJsxAttribute(attr) && attr.initializer
  const array = init && ts.isJsxExpression(init) && init.expression
  check(array && ts.isArrayLiteralExpression(array) && array.elements.length, attr ?? open,
    "请在 columns 中按展示顺序直接声明列")
  const seen = new Map<string, ts.StringLiteral>()
  const columns = array.elements.map(item => {
    const col = column(item)
    const prior = seen.get(col.key.text)
    if (prior) throw new ApiError(location(col.key), "表格列重复", "请为每列指定不同的行字段",
      [new ApiError(location(prior), "首次声明于此").diagnostic])
    seen.set(col.key.text, col.key)
    return col
  })
  return { items, key, array, columns }
}

export async function checkTables(project: Project, target: "web" | "app", elements: readonly Element[],
  states: ReadonlySet<ts.CallExpression>) {
  const tables: TableSite[] = []
  for (const element of elements) {
    check(target === "web", element, "Table 仅支持 Web")
    const { items, key, array, columns } = tableInput(element)
    const { site, sites } = await checkCollection(project, items, key, states, columns.map(c => c.key))
    tables.push({ span: location(element), ...site, columnsSpan: location(array),
      columns: columns.map(c => ({ span: c.span, colKey: c.key.text, colKeySpan: location(c.key),
        titleSpan: location(c.title), declarations: sites.get(c.key.text)! })) })
  }
  return tables
}
