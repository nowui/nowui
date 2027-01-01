import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import { hasLabel, staticLabel } from "./components.js"
import type { TreeSite } from "./facts.js"
import { fixedArray, rowRead } from "./lower-list.js"
import { treeItems } from "./trees.js"

export async function lowerTree(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[], site: TreeSite) {
  const { list: tree, text, items, textField, access } = await rowRead(project, root, site)
  const { itemsSpan, sourceSpan, rowKey, keySpan, childrenKey, childrenKeySpan, callbackSpan, rowSpan } = site
  let label: ts.JsxAttribute | undefined
  for (const attr of tree.openingElement.attributes.properties) {
    check(ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) &&
      ["items", "rowKey", "childrenKey", "accessibilityLabel"].includes(attr.name.text), attr, "固定树不支持额外属性")
    if (attr.name.text === "accessibilityLabel") label = attr
  }
  const name = staticLabel(label, tree)
  const array = await fixedArray(project, items, prefix)
  check(array.elements.length, array, "固定树须有可展示的原项")
  let bytes = Buffer.byteLength(name.value)
  check(bytes <= 49_152, label?.initializer ?? tree, "树名称超过 49152 个 UTF-8 字节")
  function measured(value: string, node: ts.Node) {
    bytes += Buffer.byteLength(value)
    check(bytes <= 49_152, node, "树名称、行键和正文合计超过 49152 个 UTF-8 字节")
    return value
  }
  const nodes = []
  for (const { item, id, value, branch, site: row } of treeItems(array, rowKey, childrenKey)) {
    check(nodes.length < 509, item, "树超过 509 个节点，页面节点总数超过 512")
    let field: ts.PropertyAssignment | undefined
    for (const prop of item.properties) {
      if (prop === branch || prop === id) continue
      check(ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        ts.isStringLiteral(prop.initializer) && prop.initializer.text.isWellFormed(), prop, "固定树的其余字段须为静态字符串")
      if (prop.name.text === textField) field = prop
    }
    check(field && ts.isStringLiteral(field.initializer), item, "缺少当前行的正文列")
    check(hasLabel(field.initializer.text), field.initializer, "树项正文须能提供可读名称")
    nodes.push({ ...row, key: measured(value.text, value),
      text: measured(field.initializer.text, field.initializer), textFieldSpan: location(field.name),
      textSpan: location(field.initializer) })
  }
  return { tree, itemsSpan, sourceSpan, arraySpan: location(array), rowKey, keySpan, childrenKey, childrenKeySpan,
    label: name.value, labelSpan: name.valueSpan, callbackSpan, rowSpan, textField, nodes, text, access }
}
