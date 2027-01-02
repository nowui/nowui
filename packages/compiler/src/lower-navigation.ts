import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import type { ClientSource } from "./client.js"
import { namedAction } from "./named-action.js"
import type { NavigationSite, SourceSpan } from "./facts.js"

// 只忽略标签间的换行缩进，行内空格需要放在 Text 内。
export function children(root: ts.JsxElement) {
  return root.children.filter(node =>
    !(ts.isJsxText(node) && /^[ \t\r\n]*$/.test(node.text) && /[\r\n]/.test(node.text)))
}

function onlyElement(root: ts.JsxElement) {
  const [item, extra] = children(root)
  check(item && ts.isJsxElement(item) && !extra, extra ?? item ?? root, "导航页需要一个直接子组件")
  return item
}

export async function imported(project: Project, id: ts.Identifier, sdk?: string) {
  const symbol = await project.checker.getSymbolAtLocation(id)
  const declaration = await symbol?.declarations[0]?.resolve()
  check(declaration && ts.isImportSpecifier(declaration), id, "需要直接具名导入")
  const statement = declaration.parent.parent.parent
  check(ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) &&
    (sdk ? statement.moduleSpecifier.text === sdk : statement.moduleSpecifier.text.startsWith(".")),
    id, sdk ? "须直接导入本端 SDK" : "须直接导入本地目标页面")
  return location(statement.moduleSpecifier)
}

export function clickAction(button: ts.JsxElement) {
  const [click, other] = button.openingElement.attributes.properties
  check(click && ts.isJsxAttribute(click) && ts.isIdentifier(click.name) && click.name.text === "onClick" &&
    click.initializer && ts.isJsxExpression(click.initializer), click ?? button, "需要直接声明 onClick")
  check(!other, other ?? button, "点击按钮暂不支持其他属性")
  return { click, handler: click.initializer.expression }
}

export function inlineAction(button: ts.JsxElement) {
  const { click, handler } = clickAction(button)
  check(handler && ts.isArrowFunction(handler) && !handler.parameters.length && !handler.modifiers?.length &&
    ts.isCallExpression(handler.body), handler ?? click, "点击处理器须用无参箭头直接调用一次动作")
  return { click, handler, go: handler.body, details: {} }
}

export async function lowerClick(project: Project, root: ts.JsxElement, client: ClientSource, nav: NavigationSite,
  name: string, prefix: readonly ts.Statement[]) {
  const button = onlyElement(root)
  const { click, handler, go, details } = prefix.length
    ? await namedAction(project, prefix, button, client.components) : inlineAction(button)
  const navigation = await navigateCall(project, go, client.sdk.name, nav, name)
  return { button, clickSpan: location(click), handlerSpan: location(handler), ...details, navigation }
}

export function routeArgument(go: ts.CallExpression, name: string, result = false) {
  const args = go.arguments[result ? 0 : 1]
  check(args && ts.isObjectLiteralExpression(args) && args.properties.length === 1,
    args ?? go, result ? "只支持直接交付一个结果字段" : "只支持直接声明一个导航参数")
  const prop = args.properties[0]
  check(prop && ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === name &&
    ts.isStringLiteral(prop.initializer) && prop.initializer.text.isWellFormed(),
    prop ?? args, result ? "请直接交付结果字段的字符串字面量" : "请直接传入目标路由的字符串字面量")
  return { name, span: location(prop), value: prop.initializer.text, valueSpan: location(prop.initializer) }
}

export async function navigateCall(project: Project, go: ts.CallExpression, sdk: string, nav: NavigationSite, name: string) {
  const at = location(go)
  check(at.file === nav.span.file && at.start === nav.span.start && at.end === nav.span.end,
    go, "仅支持本次点击直接触发的导航")
  const [route] = go.arguments
  check(route && ts.isPropertyAccessExpression(route) && ts.isIdentifier(route.expression) &&
    ts.isIdentifier(go.expression), go, "请直接调用具名导航并指定目标路由")
  const parameter = routeArgument(go, name)
  return {
    span: nav.span, routeSpan: nav.routeSpan, importSpan: await imported(project, go.expression, sdk),
    targetImportSpan: await imported(project, route.expression), parameter,
  }
}

export async function lowerReference(project: Project, root: ts.JsxElement, binding: ts.ParameterDeclaration,
  parameter: { name: string, span: SourceSpan }) {
  const text = onlyElement(root)
  const [expr, extra] = text.children
  check(!extra && expr && ts.isJsxExpression(expr) && expr.expression && !expr.dotDotDotToken,
    extra ?? expr ?? text, "目标正文只支持直接参数引用")
  const ref = expr.expression
  if (ts.isObjectBindingPattern(binding.name)) {
    const [field, more] = binding.name.elements
    check(field && !more && !field.initializer && !field.dotDotDotToken && field.name && ts.isIdentifier(field.name) &&
      (!field.propertyName || ts.isIdentifier(field.propertyName)) && (field.propertyName ?? field.name).text === parameter.name,
      more ?? field ?? binding, "需要唯一且无默认的原路由字段")
    check(ts.isIdentifier(ref), ref, "正文须直接引用解构字段")
    const [declared, used] = await project.checker.getSymbolAtLocation([field.name, ref])
    check(declared && declared === used, ref, "正文未绑定本次路由字段")
    return { text, bindingSite: { bindingSpan: location(field.name), destructureSpan: location(binding.name) },
      expressionSpan: location(ref), fieldSpan: location(ref) }
  }
  check(ts.isPropertyAccessExpression(ref) && ts.isIdentifier(ref.expression) &&
    !ref.questionDotToken && ref.name.text === parameter.name, ref, "引用须对应目标参数")
  const [declared, receiver] = await project.checker.getSymbolAtLocation([binding.name, ref.expression])
  check(declared && declared === receiver, ref.expression, "引用必须来自本次 setup 的路由参数")
  return { text, bindingSite: { bindingSpan: location(binding.name) },
    expressionSpan: location(ref), receiverSpan: location(ref.expression), fieldSpan: location(ref.name) }
}
