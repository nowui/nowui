import * as ts from "typescript/ast"
import { isUnionType, TypeFlags, type Project, type Symbol as Binding } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { isInput, onlyChild, verbatimString, type Element } from "./components.js"
import type { ComponentProperty, ComponentSite, FormSite, SourceSpan } from "./facts.js"
import { wrapped } from "./literals.js"

type Field = FormSite["fields"][number]
type Column = Omit<Field, "binding"> & { binding?: NonNullable<Field["binding"]> }
type Scope = { symbol: Binding, fields: Map<string, Column>, site: FormSite, body: ts.ConciseBody }
type Values = ReadonlyMap<ComponentSite["attributes"][number], ts.Node>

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

export function formInputs(element: Element) {
  const initial = attribute(element, "initialValues")
  const submit = attribute(element, "onSubmit")
  const child = onlyChild(element)
  const fn = ts.isJsxExpression(child) && child.expression
  check(fn && ts.isArrowFunction(fn) && fn.parameters.length === 1, child, "请直接用一个草稿参数声明表单子函数")
  const parameter = fn.parameters[0]!
  check(ts.isIdentifier(parameter.name) && !parameter.initializer && !parameter.dotDotDotToken &&
    !parameter.type && !parameter.questionToken, parameter, "请用单个标识符接收本表单推导的草稿")
  return { initial, submit, fn, draft: parameter.name }
}

export function fieldBinding(element: Element) {
  const field = attribute(element, "field")
  check(ts.isPropertyAccessExpression(field) && !field.questionDotToken && ts.isIdentifier(field.name) &&
    ts.isPropertyAccessExpression(field.expression) && !field.expression.questionDotToken &&
    field.expression.name.text === "fields" && ts.isIdentifier(field.expression.expression),
    field, "请直接引用当前表单草稿的 fields 成员")
  return { field, receiver: field.expression.expression, member: field.name }
}

async function form(project: Project, element: Element, indirect: ReadonlyMap<Binding, ts.Node>) {
  const { initial, submit, fn, draft } = formInputs(element)
  const symbol = await project.checker.getSymbolAtLocation(draft)
  check(symbol, draft, "无法定位当前表单的草稿参数")
  const use = indirect.get(symbol)
  check(!use, use ?? draft, "请直接使用本次草稿的 fields，不能改绑或传递草稿")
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
    callbackSpan: location(fn), draftSpan: location(draft), fields: [...fields.values()] }
  return { fn, scope: { symbol, fields, site, body: fn.body } }
}

function owner(element: Element, scopes: ReadonlyMap<ts.Node, Scope>) {
  for (let node = element.parent; node; node = node.parent) {
    if (ts.isFunctionLikeDeclaration(node)) return scopes.get(node)
  }
}

async function submitType(project: Project, element: Element, site: ComponentSite, values: Values) {
  let type: ComponentProperty | undefined, click: ComponentProperty | undefined
  for (const attr of site.attributes) {
    for (const prop of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
      if (prop.overriddenBy) continue
      if (prop.name === "type") type = prop
      if (prop.name === "onClick") click = prop
    }
  }
  if (!type) {
    // 普通按钮的 type?: never 不会提供提交标记。联合类型中任一支能提供时，不能假定为普通按钮。
    for (const attr of site.attributes) if (attr.kind === "spread" && attr.dynamic) {
      const node = values.get(attr)!
      const spread = await project.checker.getTypeAtLocation(node)
      for (const part of isUnionType(spread) ? await spread.getTypes() : [spread]) {
        const slot = await project.checker.getPropertyOfType(part, "type")
        if (slot) check((await project.checker.getTypeOfSymbolAtLocation(slot, node)).flags &
          (TypeFlags.Never | TypeFlags.Undefined), node, "无法核实展开中的按钮提交类型")
      }
    }
    return
  }
  let node = values.get(type)!
  while (wrapped(node)) node = node.expression
  check(!type.uncertain && ts.isStringLiteralLikeNode(node) && verbatimString(node) && node.text === "submit",
    node, "请明确声明提交按钮的 type")
  if (click) throw new ApiError(click.nameSpan, "提交按钮不能另行绑定 onClick")
  // 旧版按钮仍可通过展开接收多余的属性。须有本次 SDK 声明的提交槽。
  const open = ts.isJsxElement(element) ? element.openingElement : element
  const props = await project.checker.getContextualType(open.attributes)
  check(props && await project.checker.getPropertyOfType(props, "type"), node, "本端按钮声明不支持表单提交")
  return type.valueSpan
}

function checkEditor(site: ComponentSite, field?: SourceSpan) {
  const related = field && [new ApiError(field, "本表单字段在这里绑定").diagnostic]
  const input = isInput(site.name)
  const value = input ? "value" : "checked"
  const names = new Set<string>()
  for (const attr of site.attributes) {
    if (attr.kind === "spread" && attr.dynamic) {
      throw new ApiError(attr.span, "无法核实展开中的编辑器绑定", "请直接声明编辑器属性。", related)
    }
    for (const prop of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
      if (prop.name === "disabled" || input && prop.name === "readOnly") continue
      if (field) throw new ApiError(prop.nameSpan, "表单主编辑器不能重复控制字段", "请保留表单字段绑定。", related)
      if (prop.name !== value && prop.name !== "onChange" && prop.name !== "accessibilityLabel") {
        throw new ApiError(prop.nameSpan, "不支持此编辑器属性")
      }
      names.add(prop.name)
    }
  }
  if (!field && !(names.has(value) && names.has("onChange"))) {
    throw new ApiError(site.tagSpan, "独立控件须同时声明 " + value + " 和 onChange")
  }
  if (!field && !names.has("accessibilityLabel")) {
    throw new ApiError(site.tagSpan, "独立 " + site.name + " 须声明 accessibilityLabel")
  }
}

// 只消费已核实的本端 SDK 组件，按源码前序为每次 Form 建立独立草稿范围。
export async function checkForms(project: Project, controls: ReadonlyMap<Element, ComponentSite>,
  indirect: ReadonlyMap<Binding, ts.Node>, values: Values) {
  const scopes = new Map<ts.Node, Scope>()
  const bound = new Map<Element, SourceSpan>()
  for (const [element, site] of controls) {
    if (site.name === "Form") {
      const { fn, scope } = await form(project, element, indirect)
      scopes.set(fn, scope)
      continue
    }
    if (site.name === "Column") continue
    if (site.name === "Button") {
      const typeSpan = await submitType(project, element, site, values)
      if (!typeSpan) continue
      const scope = owner(element, scopes)
      const parent = element.parent
      let body = scope?.body
      while (body && ts.isParenthesizedExpression(body)) body = body.expression
      check(scope && ts.isJsxElement(parent) && parent === body && controls.get(parent)?.name === "Column" &&
        parent.children.some(c => ts.isJsxElement(c) && controls.get(c)?.name === "FormItem"),
        element, "提交按钮须直接属于当前表单草稿返回的 Column，并与字段项同层")
      const prior = scope.site.submitter
      if (prior) throw new ApiError(typeSpan, "同一表单重复声明提交按钮", "请保留一个明确的提交入口。", [
        new ApiError(prior.typeSpan, "首次声明在这里").diagnostic,
      ])
      scope.site = { ...scope.site, submitter: { columnSpan: location(parent), buttonSpan: site.span, typeSpan } }
      continue
    }
    if (site.name !== "FormItem") {
      checkEditor(site, bound.get(element))
      continue
    }
    const scope = owner(element, scopes)
    const { field, receiver, member } = fieldBinding(element)
    check(scope && await project.checker.getSymbolAtLocation(receiver) === scope.symbol,
      field, "请直接引用当前表单草稿的 fields 成员")
    const column = scope.fields.get(member.text)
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
  return Array.from(scopes.values(), scope => scope.site)
}
