import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import { isChoiceGroup, staticLabel } from "./components.js"
import { corePackage } from "./consumer.js"
import { children, imported, inlineAction } from "./lower-navigation.js"
import type { FormSite, StateSite } from "./facts.js"
import { booleanLiteral } from "./literals.js"
import { lowerForm } from "./lower-form.js"

// 只承接同一页面实例的一个状态，初值由各自的展示形状核对。
export function stateBindings(root: ts.JsxElement, prefix: readonly ts.Statement[], state: StateSite) {
  const [first, more] = prefix
  check(first && ts.isVariableStatement(first) && first.declarationList.flags & ts.NodeFlags.Const,
    first ?? root, "需要单个 const 状态绑定")
  check(!more, more ?? root, "状态页不能跳过其他语句")
  const [decl, next] = first.declarationList.declarations
  check(!next, next ?? first, "状态须单独声明")
  check(decl && ts.isArrayBindingPattern(decl.name) && decl.initializer && ts.isCallExpression(decl.initializer),
    decl ?? first, "请直接绑定状态和更新函数")
  const call = decl.initializer
  const at = location(call)
  check(at.file === state.span.file && at.start === state.span.start && at.end === state.span.end && ts.isIdentifier(call.expression),
    call, "需要本端直接导入的 useState")
  const [value, setter] = decl.name.elements
  check(state.bindings.length === 2 && decl.name.elements.length === 2 &&
    value && ts.isBindingElement(value) && value.name && ts.isIdentifier(value.name) &&
    setter && ts.isBindingElement(setter) && setter.name && ts.isIdentifier(setter.name),
    decl.name, "需要状态值和更新函数两个绑定")
  const initial = call.arguments[0]
  return { value: value.name, setter: setter.name, initial, call, id: call.expression }
}

export function stateBinding(root: ts.JsxElement, prefix: readonly ts.Statement[], state: StateSite) {
  const binding = stateBindings(root, prefix, state)
  const { initial, call } = binding
  check(initial && ts.isStringLiteral(initial) && initial.text.isWellFormed(), initial ?? call, "状态初值仅支持字符串字面量")
  return { ...binding, initial }
}

type DirectControl = "DatePicker" | "TimePicker" | "InputNumber" | "Switch" | "RadioGroup" | "CheckboxGroup"

function controlledInput(input: ts.JsxSelfClosingElement, name: "Input" | DirectControl) {
  const property = name === "Switch" ? "checked" : "value"
  const group = isChoiceGroup(name)
  const allowed = [property, "onChange", "accessibilityLabel"]
  if (group || name === "Switch") allowed.push("disabled")
  if (group) allowed.push("options")
  const props = new Map<string, ts.JsxAttribute>()
  for (const attr of input.attributes.properties) {
    check(ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) &&
      allowed.includes(attr.name.text) && !props.has(attr.name.text),
      attr, "独立 " + name + " 只支持直接声明 " + allowed.join("、"))
    props.set(attr.name.text, attr)
  }
  function expression(attr: ts.JsxAttribute) {
    const expr = attr.initializer
    check(expr && ts.isJsxExpression(expr) && !expr.dotDotDotToken && expr.expression, attr, "请直接提供属性表达式")
    return expr.expression
  }
  const value = props.get(property), change = props.get("onChange")
  check(value && change, input, name + " 需要同时声明受控值和变更处理器")
  const label = staticLabel(props.get("accessibilityLabel"), input)
  const read = expression(value), handler = expression(change)
  check(ts.isIdentifier(read), read, "输入值须直接读取本次状态")
  const attr = props.get("disabled")
  const at = attr?.initializer && expression(attr)
  const disabled = attr && { value: at ? booleanLiteral(at) : true, span: location(attr), valueSpan: location(at ?? attr.name) }
  const options = props.get("options")
  return { read, handler, disabled, options: options && expression(options), fields: {
    label: label.value, labelSpan: label.valueSpan,
    valueSpan: location(value), readSpan: location(read), changeSpan: location(change),
    handlerSpan: location(handler),
  } }
}

function inputAction(input: ts.JsxSelfClosingElement) {
  const { read, handler, fields } = controlledInput(input, "Input")
  check(ts.isArrowFunction(handler) && !handler.modifiers?.length && handler.parameters.length === 1,
    handler, "变更处理器须用同步单参箭头函数")
  const param = handler.parameters[0]!
  check(ts.isIdentifier(param.name) && !param.initializer && !param.dotDotDotToken && !param.questionToken,
    param, "请直接绑定本次变更参数")
  const update = handler.body
  check(ts.isCallExpression(update) && !update.questionDotToken && ts.isIdentifier(update.expression) &&
    update.arguments.length === 1, update, "变更时须直接调用一次状态更新函数")
  const argument = update.arguments[0]!
  check(ts.isIdentifier(argument), argument, "请直接传递本次变更参数")
  return { read, parameter: param.name, argument, invoked: update.expression, fields: {
    ...fields, parameterSpan: location(param.name),
    update: { span: location(update), setterSpan: location(update.expression), argumentSpan: location(argument) },
  } }
}

// 直接受控的编辑器不经过回调参数。核对同一次状态的两个绑定。
export async function directInput(project: Project, root: ts.JsxElement, name: DirectControl,
  value: ts.Identifier, setter: ts.Identifier, type?: ts.Identifier) {
  const [input, extra] = children(root)
  const kind = name === "Switch" ? "开关" : name === "InputNumber" ? "数值输入" : isChoiceGroup(name) ? "选择组" : "选择器"
  check(!extra, extra ?? root, kind + "页不能跳过其他子项")
  check(input && ts.isJsxSelfClosingElement(input), input ?? root, "请在 Page 中直接声明独立" + kind)
  const { read, handler, fields, disabled, options } = controlledInput(input, name)
  check(ts.isIdentifier(handler), handler, "请直接传入本次" + kind + "状态的更新函数")
  const nodes = [value, read, setter, handler]
  if (type) nodes.push(type)
  const [bound, shown, write, change, symbol] = await project.checker.getSymbolAtLocation(nodes)
  check(bound && shown === bound, read, "输入值未绑定本次状态")
  check(write && change === write, handler, "更新函数未绑定本次状态")
  return { input, fields, disabled, symbol, options }
}

export async function lowerSwitch(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, sdk: string) {
  const { value, setter, initial, call, id } = stateBindings(root, prefix, state)
  check(initial && !call.questionDotToken && !call.typeArguments, call, "请直接初始化开关状态")
  const init = {
    span: state.span, importSpan: await imported(project, id, sdk),
    initial: booleanLiteral(initial), initialSpan: state.initialSpan, bindingSpan: state.bindings[0]!, setterSpan: state.bindings[1]!,
  }
  const { input, fields, disabled } = await directInput(project, root, "Switch", value, setter)
  const { valueSpan: checkedSpan, ...rest } = fields
  return { init, input, fields: { ...rest, checkedSpan, ...(disabled && { disabled }) } }
}

export async function lowerNumberInput(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, sdk: string) {
  const { value, setter, initial, call, id } = stateBindings(root, prefix, state)
  check(initial && ts.isNullLiteral(initial), initial ?? call, "独立数值输入只支持 null 初值")
  const type = call.typeArguments?.[0]
  check(!call.questionDotToken && type && call.typeArguments?.length === 1 && ts.isUnionTypeNode(type) &&
    type.types.length === 2 && type.types.some(t => ts.isLiteralTypeNode(t) && ts.isNullLiteral(t.literal)),
    type ?? call, "请直接声明 Decimal | null 状态")
  const decimal = type.types.find(ts.isTypeReferenceNode)
  check(decimal && ts.isIdentifier(decimal.typeName) && !decimal.typeArguments, type, "请使用 Core 的 Decimal 类型")
  const { input, fields, symbol } = await directInput(project, root, "InputNumber", value, setter, decimal.typeName)
  const decl = symbol?.declarations.length === 1 && await symbol.declarations[0]!.resolve()
  check(decl && ts.isImportSpecifier(decl) && (decl.propertyName ?? decl.name).text === "Decimal",
    decimal, "须直接从 Core 具名导入 Decimal")
  const from = decl.parent.parent.parent
  check(ts.isImportDeclaration(from) && ts.isStringLiteral(from.moduleSpecifier) && from.moduleSpecifier.text === corePackage,
    decimal, "请从 Core 根入口导入 Decimal")
  const { coreDigest } = await import("./core.js")
  return { input, fields, init: {
    span: state.span, importSpan: await imported(project, id, sdk),
    initialSpan: state.initialSpan, bindingSpan: state.bindings[0]!, setterSpan: state.bindings[1]!,
    typeSpan: location(type), decimalSpan: location(decimal), coreSpan: location(from.moduleSpecifier), coreDigest,
  } }
}

export async function stateText(project: Project, sdk: string, text: ts.JsxElement, state: StateSite,
  { initial, id }: ReturnType<typeof stateBinding>) {
  const [expr, tail] = text.children
  check(!tail && expr && ts.isJsxExpression(expr) && !expr.dotDotDotToken && expr.expression &&
    ts.isIdentifier(expr.expression), tail ?? expr ?? text, "正文只支持直接读取状态标识符")
  const init = {
    span: state.span, importSpan: await imported(project, id, sdk),
    initial: initial.text, initialSpan: state.initialSpan, bindingSpan: state.bindings[0]!, setterSpan: state.bindings[1]!,
  }
  const expressionSpan = location(expr.expression)
  return { init, read: expr.expression, expressionSpan }
}

export async function lowerState(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, sdk: string, form?: FormSite) {
  const binding = stateBinding(root, prefix, state)
  const { value, setter, initial, call } = binding
  const [first, second, extra] = children(root)
  check(!extra, extra ?? root, "不能跳过其他子项")
  const input = first && ts.isJsxSelfClosingElement(first) ? first : undefined
  const text = input || form ? second : first
  check(text && ts.isJsxElement(text), text ?? root, "状态页须用 Text 直接回显状态")
  const { init, read: displayRead, expressionSpan } = await stateText(project, sdk, text, state, binding)
  if (form) {
    check(first && ts.isJsxElement(first), first ?? root, "请在正文前直接声明表单")
    check(!call.questionDotToken && !call.typeArguments?.length, call, "请直接初始化文本状态")
    return { init, text, expressionSpan, ...await lowerForm(project, first, form, value, setter, displayRead) }
  }
  if (input) {
    check(initial.text === "" && initial.end - initial.getStart() === 2, initial, "独立 Input 只支持空字符串初值")
    check(!call.questionDotToken && !call.typeArguments?.length, call, "请直接初始化文本状态")
    const action = inputAction(input)
    const [bound, display, write, invoked, read, parameter, argument] = await project.checker.getSymbolAtLocation([
      value, displayRead, setter, action.invoked, action.read, action.parameter, action.argument,
    ])
    check(bound && read === bound, action.read, "输入值未绑定本次状态")
    check(display === bound, displayRead, "正文读取未绑定本次状态")
    check(write && invoked === write, action.invoked, "更新函数未绑定本次状态")
    check(parameter && parameter === argument, action.argument, "实参须为本次变更参数")
    return { init, text, expressionSpan, input, fields: action.fields }
  }
  check(second && ts.isJsxElement(second), second ?? root, "需要依次直接声明 Text 和 Button")
  const { click, handler, go: update } = inlineAction(second)
  check(ts.isIdentifier(update.expression) && !update.questionDotToken && update.arguments.length === 1,
    update, "请直接调用本次状态的更新函数")
  const argument = update.arguments[0]
  check(argument && ts.isStringLiteral(argument) && argument.text.isWellFormed(), argument ?? update,
    "状态更新仅支持字符串字面量")
  const [bound, read, write, invoked] = await project.checker.getSymbolAtLocation([
    value, displayRead, setter, update.expression,
  ])
  check(bound && read === bound, displayRead, "正文读取未绑定本次状态")
  check(write && invoked === write, update.expression, "更新函数未绑定本次状态")
  return { init, text, expressionSpan, button: second, fields: {
    clickSpan: location(click), handlerSpan: location(handler),
    update: { span: location(update), setterSpan: location(update.expression), value: argument.text, valueSpan: location(argument) },
  } }
}
