import * as ts from "typescript/ast"
import { ApiError, check, location } from "./api/source.js"
import { directChildren, hasLabel, onlyChild, type Element } from "./components.js"
import type { IndexListSite, SourceSpan } from "./facts.js"
import { ungroup } from "./symbols.js"

function sectionFields(section: ts.JsxElement) {
  const open = section.openingElement
  let value: ts.Expression | undefined
  let label: ts.Expression | undefined
  for (const attr of open.attributes.properties) {
    check(ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name), attr, "请直接声明索引段的 value 和 label")
    const name = attr.name.text
    if (name !== "value" && name !== "label") continue
    const init = attr.initializer
    check(init && (ts.isStringLiteral(init) || ts.isJsxExpression(init)), attr, "索引段属性须有值")
    const expression = ts.isJsxExpression(init) ? init.expression : init
    check(expression, attr, "索引段属性须有值")
    // JSX 引号内的实体保留原文，不能据此判重或确认名称。
    check(!ts.isStringLiteral(init) || !/&#?\w+;|[\r\n]/.test(init.text),
      expression, "请在花括号中用字符串表达索引段的特殊字符")
    if (name === "value") value = expression
    else label = expression
  }
  check(value && label, open.tagName, "索引段需要 value 和 label")
  const id = ungroup(value)
  check(ts.isStringLiteralLikeNode(id) && id.text.isWellFormed() && hasLabel(id.text),
    id, "索引段 value 须为非空的固定字符串")
  // 只核实直接字面量。动态名称及翻译保留原表达式，交由展示时核实。
  let text = label
  while (ts.isParenthesizedExpression(text) || ts.isSatisfiesExpression(text) ||
    ts.isAssertionExpression(text) || ts.isNonNullExpression(text)) text = text.expression
  if (ts.isStringLiteralLikeNode(text)) {
    check(text.text.isWellFormed() && hasLabel(text.text), text, "索引段 label 须为有效的非空白文字")
  }
  return { id: id.text, valueSpan: location(value), labelSpan: location(label) }
}

// 仅连接同一份 SDK 绑定判定中的节点。段值在一个 IndexList 内唯一，行键仍归直属 List。
export function checkIndexLists(target: "web" | "app", indexes: ReadonlyMap<Element, "IndexList" | "IndexSection">,
  listElements: readonly Element[]) {
  const result: IndexListSite[] = []
  if (!indexes.size) return result
  const lists = new Set(listElements)
  for (const [element, name] of indexes) {
    check(target === "app", element, name + " 仅支持 App")
    if (name === "IndexSection") {
      check(ts.isJsxElement(element.parent) && indexes.get(element.parent) === "IndexList",
        element, "IndexSection 须直接属于本端 IndexList")
      continue
    }
    check(ts.isJsxElement(element), element, "IndexList 须直接声明索引段")
    const seen = new Map<string, SourceSpan>()
    const sections = directChildren(element).map(section => {
      check(ts.isJsxElement(section) && indexes.get(section) === "IndexSection",
        section, "IndexList 的直接子项须为本端 IndexSection")
      const { id, valueSpan, labelSpan } = sectionFields(section)
      const prior = seen.get(id)
      if (prior) throw new ApiError(valueSpan, "索引段值重复", "请在同一索引列表内使用不同的 value",
        [new ApiError(prior, "首次声明于此").diagnostic])
      seen.set(id, valueSpan)
      const list = onlyChild(section)
      check(ts.isJsxElement(list) && lists.has(list), list, "IndexSection 须直接包含本端 List")
      return { span: location(section), valueSpan, labelSpan, listSpan: location(list) }
    })
    check(sections.length, element, "IndexList 至少需要一个索引段")
    result.push({ span: location(element), sections })
  }
  return result
}
