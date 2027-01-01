import * as ts from "typescript/ast"
import { check, location } from "./api/source.js"
import type { ClientSource } from "./client.js"
import type { SourceSpan } from "./facts.js"
import { children } from "./lower-navigation.js"
import type { ImageInput } from "./resources.js"

function same(a: SourceSpan, b: SourceSpan) {
  return a.file === b.file && a.start === b.start && a.end === b.end
}

// 成员绑定及原件摘要由同一 Project 的 checkResources 核实。用途取自实际属性，不按资源内容合并。
export function lowerImage(client: ClientSource, root: ts.JsxElement, input: ImageInput) {
  const [element, extra] = children(root)
  check(element && ts.isJsxSelfClosingElement(element) && !extra, extra ?? element ?? root, "只支持直接声明单个 Image 或 Icon")
  const site = client.components.find(c => same(c.span, location(element)))
  check((site?.name === "Image" || site?.name === "Icon") && site.origin.kind === "sdk" && client.components.length === 2,
    element.tagName, "只支持本端 Image 或 Icon 原声明")
  const icon = site.name === "Icon"
  const kind = icon ? "icon" : "image"
  const { resources, catalog, originals } = input
  const imports = client.imports.filter(i => i.target === resources.declaration.file)
  check(client.resources === resources && imports.length === 1 && imports[0]!.span.file === site.span.file,
    element, "需直接导入本次核对的本端资源声明")
  const fields = new Map<string, ts.JsxAttribute>()
  for (const attr of element.attributes.properties) {
    check(ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name), attr, "不能从展开推断资源属性")
    const key = attr.name.text
    check((["source", "decorative", "accessibilityLabel"].includes(key) ||
      !icon && ["fallback", "width", "height"].includes(key)) &&
      !fields.has(key), attr, "请核对当前资源的直接属性和辅助语义")
    fields.set(key, attr)
  }
  function property(name: string) {
    const attr = fields.get(name)
    check(attr, root, "Image 缺少 " + name)
    const init = attr.initializer
    check(init && ts.isJsxExpression(init) && init.expression && !init.dotDotDotToken, attr, "须直接指定资源成员或固定值")
    return { attr, value: init.expression }
  }
  function resource(name: string) {
    const { attr, value } = property(name)
    const use = resources.uses.find(u => same(location(attr), u.attributeSpan))
    check(use && ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.name) &&
      same(use.span, location(value)) && value.name.text === use.name, value, "原资源使用位置不匹配")
    return { ...use, nameSpan: location(attr.name), memberSpan: location(value.name) }
  }
  function size(name: string) {
    const { attr, value } = property(name)
    check(ts.isNumericLiteral(value) && Number.isSafeInteger(Number(value.text)) && Number(value.text) > 0,
      value, "展示宽高只支持直接正整数字面量")
    return { value: Number(value.text), span: location(attr), valueSpan: location(value) }
  }
  const source = resource("source")
  const fallback = fields.has("fallback") ? resource("fallback") : undefined
  check(resources.uses.length === (fallback ? 2 : 1) && (!fallback || fallback.name !== source.name),
    fields.get("fallback") ?? element, "回退图须有独立的原成员")
  const decorative = fields.get("decorative")
  let meaning
  if (decorative) {
    check(!decorative.initializer && !fields.has("accessibilityLabel"), decorative, "装饰性属性须直接声明")
    meaning = { decorative: location(decorative) }
  } else {
    const label = fields.get("accessibilityLabel")
    const init = label?.initializer
    const value = init && ts.isJsxExpression(init) ? init.expression : init
    check(label && value && ts.isStringLiteral(value) && value.text.isWellFormed() && value.text.trim() &&
      (init !== value || !/[&\r\n]/.test(value.text)), label ?? element, "须明确非空静态辅助名称")
    meaning = { accessibilityLabel: { value: value.text, span: location(label), valueSpan: location(value) } }
  }
  const entries = resources.entries.map(entry => {
    const original = originals.get(entry.name)
    check(original && entry.kind === kind && original.file !== resources.declaration.file,
      element, "须使用本次核对的对应资源原件")
    return { ...entry, ...original }
  })
  const body = { span: site.span, tagSpan: site.tagSpan, importSpan: site.origin.importSpan,
    resourceImportSpan: imports[0]!.span, source, ...(fallback && { fallback }),
    ...(icon ? {} : { width: size("width"), height: size("height") }), ...meaning,
    resources: { digest: resources.digest, catalog, declaration: resources.declaration, entries } }
  return { kind, body }
}
