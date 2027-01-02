import * as ts from "typescript/ast"
import type { Symbol as Binding } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { checkLiteralLabel, verbatimString } from "./components.js"
import type { SourceSpan } from "./facts.js"
import { properties, unwrap } from "./literals.js"

export type Choice = { multiple: boolean, options?: ts.Expression, value?: ts.Expression, onChange?: ts.Expression }
export type ChoiceScope = {
  states: ReadonlySet<ts.CallExpression>
  renders: readonly ts.Node[]
  pageRoots: ReadonlySet<ts.Node>
}

function checkOptions(array: ts.Expression) {
  if (!ts.isArrayLiteralExpression(array)) return
  const names = new Set(["key", "label"])
  const keys = new Map<string, SourceSpan>()
  for (const item of array.elements) {
    const fields = properties(item, unwrap, names)
    const label = fields.get("label")
    if (label) checkLiteralLabel(label.value, "选项名称须为有效的非空白文字")
    const field = fields.get("key")
    const key = field && unwrap(field.value)
    if (!key || !ts.isStringLiteralLikeNode(key)) continue
    check(key.text.length, key, "选项键不能为空串")
    const prior = keys.get(key.text)
    if (prior) throw new ApiError(location(key), "选项键重复", "请为同组的每个选项指定不同的 key",
      [new ApiError(prior, "首次声明于此").diagnostic])
    keys.set(key.text, location(key))
  }
  // 只知道部分键时可查重复，不能据此断定某项不存在。
  return keys.size === array.elements.length ? keys : undefined
}

export function selectedKey(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral,
  selected: Map<string, SourceSpan>, keys?: { has(key: string): boolean }) {
  const span = location(node)
  check(!keys || keys.has(node.text), node, "选择值须为本组选项中的字符串键")
  const prior = selected.get(node.text)
  if (prior) throw new ApiError(span, "多选初始键重复", "每个键只选择一次。", [
    new ApiError(prior, "首次选中于此").diagnostic,
  ])
  selected.set(node.text, span)
  return span
}

// 只认 setup 直接返回的唯一 render。其他钩子、分支或间接调用可能先换掉状态。
function firstPages(scope: ChoiceScope) {
  const pages = new Map<ts.Node, ts.Node>()
  for (const render of scope.renders) {
    const result = render.parent
    if (!ts.isObjectLiteralExpression(result) || result.properties.length !== 1 ||
      !ts.isReturnStatement(result.parent) || !ts.isBlock(result.parent.parent)) continue
    const block = result.parent.parent
    if (block.statements.some(s => s !== result.parent && !ts.isVariableStatement(s))) continue
    const fn = ts.isPropertyAssignment(render) ? render.initializer : render
    if (!(ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn) || ts.isFunctionExpression(fn)) || !fn.body) continue
    let body = fn.body
    if (ts.isBlock(body)) {
      const [first, extra] = body.statements
      if (!first || extra || !ts.isReturnStatement(first) || !first.expression) continue
      body = first.expression
    }
    const root = unwrap(body)
    if (scope.pageRoots.has(root)) pages.set(block, root)
  }
  return pages
}

export async function checkChoices(groups: readonly Choice[], references: ReadonlyMap<Binding, readonly ts.Node[]>,
  scope?: ChoiceScope) {
  const options = new Map<ts.Node, ReturnType<typeof checkOptions>>()
  const bindings = new Map<ts.Node, ts.BindingElement>()
  for (const group of groups) {
    if (group.options) options.set(group.options, checkOptions(group.options))
  }
  for (const [symbol, refs] of references) {
    // 同一数组可供多组共用。除已证生效的属性外，任何其他引用都可能改写数组。
    if (refs.every(ref => options.has(ref))) {
      const decl = await symbol.valueDeclaration?.resolve()
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isVariableDeclarationList(decl.parent) &&
        decl.parent.flags & ts.NodeFlags.Const && ts.isVariableStatement(decl.parent.parent) &&
        !decl.parent.parent.modifiers) {
        const keys = checkOptions(unwrap(decl.initializer))
        for (const ref of refs) options.set(ref, keys)
      }
    }
    // 已收集的引用含解构原名。只取除声明外恰有一个用处的绑定。
    if (!scope?.states.size || refs.length !== 2) continue
    for (const [i, ref] of refs.entries()) {
      if (ts.isBindingElement(ref.parent) && ref.parent.name === ref) bindings.set(refs[1 - i]!, ref.parent)
    }
  }
  const pages = scope && bindings.size ? firstPages(scope) : undefined
  for (const group of groups) {
    let value = group.value
    if (!value) continue
    if (ts.isIdentifier(value)) {
      const part = bindings.get(value)
      const setter = group.onChange && bindings.get(group.onChange)
      if (!part || !setter || !ts.isArrayBindingPattern(part.parent) ||
        part.parent.elements[0] !== part || part.parent.elements[1] !== setter) continue
      const decl = part.parent.parent
      if (!ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) ||
        !(decl.parent.flags & ts.NodeFlags.Const)) continue
      const call = decl.initializer
      if (!call || !ts.isCallExpression(call) || !scope?.states.has(call)) continue
      const attr = value.parent.parent
      if (!ts.isJsxAttribute(attr) || !ts.isJsxAttributes(attr.parent)) continue
      const control = attr.parent.parent
      if (!ts.isJsxSelfClosingElement(control) || control.parent !== pages?.get(decl.parent.parent.parent)) continue
      value = unwrap(call.arguments[0]!)
    }
    const items = group.multiple ? ts.isArrayLiteralExpression(value) && value.elements.map(unwrap) : [value]
    if (!items || !items.every(ts.isStringLiteralLikeNode) || !items.every(verbatimString)) continue
    const selected = new Map<string, SourceSpan>()
    const keys = group.options && options.get(group.options)
    for (const item of items) selectedKey(item, selected, keys)
  }
}
