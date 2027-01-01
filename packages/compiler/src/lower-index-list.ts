import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import type { IndexListSite, ListSite, SourceSpan } from "./facts.js"
import { sectionFields } from "./index-lists.js"
import { collectionSource } from "./lists.js"
import { fixedAttributes, lowerRows, rowRead } from "./lower-list.js"
import { children } from "./lower-navigation.js"
import { original } from "./pages.js"

type Tag = (element: ts.JsxElement, name: string) => { span: SourceSpan, tagSpan: SourceSpan, importSpan: SourceSpan }

export async function lowerIndexList(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  site: IndexListSite, lists: readonly ListSite[], tag: Tag) {
  const [index, extra] = children(root)
  check(index && ts.isJsxElement(index) && !extra && index.getStart() === site.span.start && index.end === site.span.end,
    extra ?? index ?? root, "Page 须直接包含一个 IndexList")
  const head = tag(index, "IndexList")
  const declared = new Set<ts.VariableDeclaration>()
  for (const stmt of prefix) {
    check(ts.isVariableStatement(stmt) && stmt.declarationList.flags & ts.NodeFlags.Const,
      stmt, "固定索引不能跳过额外语句")
    for (const decl of stmt.declarationList.declarations) {
      check(ts.isIdentifier(decl.name) && decl.initializer && ts.isArrayLiteralExpression(decl.initializer),
        decl, "请直接声明固定数组")
      declared.add(decl)
    }
  }
  const used = new Set<ts.VariableDeclaration>()
  const parts = children(index)
  check(parts.length === site.sections.length && lists.length === parts.length, index, "不能跳过额外的索引段或列表")
  // 同一页共计页身份、Page、IndexList、每段的 IndexSection 和 List、每行 Text。
  const budget = { nodes: 3, bytes: 0 }
  const sections = []
  for (const [i, section] of parts.entries()) {
    const proof = site.sections[i]!
    check(ts.isJsxElement(section) && section.getStart() === proof.span.start && section.end === proof.span.end,
      section, "需要直接索引段")
    const sectionTag = tag(section, "IndexSection")
    fixedAttributes(section, ["value", "label"], "固定索引段只支持 value 和 label")
    const { id: value, text: label, valueSpan, labelSpan } = sectionFields(section)
    if (!label) throw new ApiError(labelSpan, "固定索引需要静态名称")
    budget.nodes += 2
    check(budget.nodes <= 512, section, "列表页面节点总数超过 512")
    budget.bytes += Buffer.byteLength(value)
    if (budget.bytes > 49_152) throw new ApiError(valueSpan, "索引页键和文字合计超过 49152 个 UTF-8 字节")
    budget.bytes += Buffer.byteLength(label)
    if (budget.bytes > 49_152) throw new ApiError(labelSpan, "索引页键和文字合计超过 49152 个 UTF-8 字节")

    const listSite = lists[i]!
    const { itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan } = listSite
    const { list, text, items, textField, access, key, column } = await rowRead(project, section, listSite)
    check(listSite.span.file === proof.listSpan.file && listSite.span.start === proof.listSpan.start &&
      listSite.span.end === proof.listSpan.end && list.getStart() === proof.listSpan.start && list.end === proof.listSpan.end,
      list, "索引段与选用的列表不符")
    let array = items
    let emptyTypeSpan: SourceSpan | undefined
    if (ts.isIdentifier(items)) {
      const decl = await original(project, items)
      check(decl && ts.isVariableDeclaration(decl) && declared.has(decl) && decl.initializer, items,
        "请直接引用当前 setup 的固定数组")
      used.add(decl)
      array = decl.initializer
      if (ts.isArrayLiteralExpression(array) && !array.elements.length) {
        // 原键已由 checkLists 核对。没有行可读时，正文也必须来自同一显式行类型。
        check(decl.type, array, "空索引段需要显式的数组类型")
        const { stringField } = await collectionSource(project, items, key)
        await stringField(column)
        emptyTypeSpan = location(decl.type)
      }
    }
    check(ts.isArrayLiteralExpression(array), array, "只支持直接声明的固定数组")
    const rows = emptyTypeSpan ? undefined : lowerRows(array, listSite, textField, budget)
    sections.push({ ...sectionTag, value, valueSpan, label, labelSpan, emptyTypeSpan, list: {
      ...tag(list, "List"), itemsSpan, sourceSpan, arraySpan: location(array), rowKey, keySpan, callbackSpan, rowSpan,
      textField, rows, text: { ...tag(text, "Text"), ...access }
    } })
  }
  for (const decl of declared) check(used.has(decl), decl, "固定索引不能跳过未使用的数组")
  return { ...head, sections }
}
