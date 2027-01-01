import * as ts from "typescript/ast"
import { TypeFlags, type Project, type Symbol as Binding } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import type { Element } from "./components.js"
import type { ComponentSite, FormSite, SourceSpan } from "./facts.js"

export function isControl(name: string) {
  return name === "Form" || name === "FormItem" || name === "Input" || name === "Switch"
}

export function checkControlUse(node: ts.Node) {
  let use = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
  while (ts.isParenthesizedExpression(use.parent)) use = use.parent
  const owner = use.parent
  if (ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name) && owner.initializer === use &&
    ts.isVariableDeclarationList(owner.parent) && owner.parent.flags & ts.NodeFlags.Const) return owner.name
  check((ts.isJsxOpeningElement(owner) || ts.isJsxSelfClosingElement(owner) ||
    ts.isJsxClosingElement(owner)) && owner.tagName === use, use, "请用 JSX 直接声明表单和编辑器")
}

type Field = FormSite["fields"][number]
type Column = Omit<Field, "binding"> & { binding?: NonNullable<Field["binding"]> }
type Scope = { symbol: Binding, fields: Map<string, Column> }

function attribute(element: Element, name: string) {
  const open = ts.isJsxElement(element) ? element.openingElement : element
  let value: ts.Expression | undefined
  for (const attr of open.attributes.properties) {
    check(ts.isJsxAttribute(attr), attr, "表单和字段项须直接声明属性")
    if (attr.name.getText() !== name) continue
    const init = attr.initializer
    check(init && ts.isJsxExpression(init) && init.expression, attr, "请直接声明 " + name)
    value = init.expression
  }
  check(value, open.tagName, "缺少 " + name)
  return value
}

function onlyChild(element: Element) {
  check(ts.isJsxElement(element), element, "需要一个直接子项")
  const children = element.children.filter(child => !(ts.isJsxText(child) && !child.text.trim()) &&
    !(ts.isJsxExpression(child) && !child.expression))
  check(children.length === 1, children[1] ?? element, "只能声明一个直接子项")
  return children[0]!
}

async function form(project: Project, element: Element, indirect: ReadonlyMap<Binding, ts.Node>) {
  const initial = attribute(element, "initialValues")
  const submit = attribute(element, "onSubmit")
  const child = onlyChild(element)
  const fn = ts.isJsxExpression(child) && child.expression
  check(fn && ts.isArrowFunction(fn) && fn.parameters.length === 1, child, "请直接用一个草稿参数声明表单子函数")
  const parameter = fn.parameters[0]!
  check(ts.isIdentifier(parameter.name) && !parameter.initializer && !parameter.dotDotDotToken &&
    !parameter.type && !parameter.questionToken, parameter, "请用单个标识符接收本表单推导的草稿")
  const symbol = await project.checker.getSymbolAtLocation(parameter.name)
  check(symbol, parameter.name, "无法定位当前表单的草稿参数")
  const use = indirect.get(symbol)
  check(!use, use ?? parameter, "请直接使用本次草稿的 fields，不能改绑或传递草稿")
  check(ts.isObjectLiteralExpression(initial) && initial.properties.length, initial, "请直接声明表单初值对象")
  const fields = new Map<string, Column>()
  for (const property of initial.properties) {
    check(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name), property, "请直接声明具名表单初值")
    const name = property.name.text
    check(name !== "__proto__" && !fields.has(name), property.name, "表单初值需要不同的自有字段")
    const value = property.initializer
    const { flags } = await project.checker.getTypeAtLocation(value)
    const kind = flags & TypeFlags.StringLike ? "text" : flags & TypeFlags.BooleanLike ? "boolean" : undefined
    check(kind, value, "表单初值只支持可确定的文本或布尔值")
    fields.set(name, { name, kind, nameSpan: location(property.name), valueSpan: location(value) })
  }
  const site: FormSite = { span: location(element), initialSpan: location(initial), submitSpan: location(submit),
    callbackSpan: location(fn), draftSpan: location(parameter.name), fields: [...fields.values()] }
  return { fn, scope: { symbol, fields }, site }
}

function owner(element: Element, scopes: ReadonlyMap<ts.Node, Scope>) {
  for (let node = element.parent; node; node = node.parent) {
    if (ts.isFunctionLikeDeclaration(node)) return scopes.get(node)
  }
}

function checkEditor(site: ComponentSite, field?: SourceSpan) {
  const related = field && [new ApiError(field, "本表单字段在这里绑定").diagnostic]
  const value = site.name === "Input" ? "value" : "checked"
  const names = new Set<string>()
  for (const attr of site.attributes) {
    if (attr.kind === "spread" && attr.dynamic) {
      throw new ApiError(attr.span, "无法核实展开中的编辑器绑定", "请直接声明编辑器属性。", related)
    }
    for (const prop of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
      if (prop.name === "disabled" || site.name === "Input" && prop.name === "readOnly") continue
      if (field) throw new ApiError(prop.nameSpan, "表单主编辑器不能重复控制字段", "请保留表单字段绑定。", related)
      if (prop.name !== value && prop.name !== "onChange") throw new ApiError(prop.nameSpan, "不支持此编辑器属性")
      names.add(prop.name)
    }
  }
  if (!field && !(names.has(value) && names.has("onChange"))) {
    throw new ApiError(site.tagSpan, "独立控件须同时声明 " + value + " 和 onChange")
  }
}

// 只消费已核实的本端 SDK 组件，按源码前序为每次 Form 建立独立草稿范围。
export async function checkForms(project: Project, controls: ReadonlyMap<Element, ComponentSite>,
  indirect: ReadonlyMap<Binding, ts.Node>) {
  const forms: FormSite[] = []
  const scopes = new Map<ts.Node, Scope>()
  const bound = new Map<Element, SourceSpan>()
  for (const [element, site] of controls) {
    if (site.name === "Form") {
      const { fn, scope, site } = await form(project, element, indirect)
      scopes.set(fn, scope)
      forms.push(site)
      continue
    }
    if (site.name !== "FormItem") {
      checkEditor(site, bound.get(element))
      continue
    }
    const scope = owner(element, scopes)
    const field = attribute(element, "field")
    check(scope && ts.isPropertyAccessExpression(field) && !field.questionDotToken && ts.isIdentifier(field.name) &&
      ts.isPropertyAccessExpression(field.expression) && !field.expression.questionDotToken &&
      field.expression.name.text === "fields" && ts.isIdentifier(field.expression.expression) &&
      await project.checker.getSymbolAtLocation(field.expression.expression) === scope.symbol,
      field, "请直接引用当前表单草稿的 fields 成员")
    const column = scope.fields.get(field.name.text)
    check(column, field, "字段未在当前表单声明初值")
    if (column.binding) {
      throw new ApiError(location(field), "同一表单字段重复绑定", "请保留一个主编辑器。", [
        new ApiError(column.binding.fieldSpan, "首次绑定在此处").diagnostic,
      ])
    }
    const child = onlyChild(element)
    const editor = column.kind === "text" ? "Input" : "Switch"
    check((ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) && controls.get(child)?.name === editor,
      child, "该字段的直接主编辑器须为本端 " + editor)
    const fieldSpan = location(field)
    bound.set(child, fieldSpan)
    column.binding = { itemSpan: site.span, fieldSpan, editor, editorSpan: location(child) }
  }
  return forms
}
