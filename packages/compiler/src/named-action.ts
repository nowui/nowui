import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import type { ComponentSite } from "./facts.js"
import { original } from "./pages.js"

function booleanOption(name: ts.Node, value?: ts.Node) {
  return ts.isIdentifier(name) && (name.text === "disabled" || name.text === "loading") &&
    (value?.kind === ts.SyntaxKind.TrueKeyword || value?.kind === ts.SyntaxKind.FalseKeyword)
}

// setup 初始化选项，render 按原顺序展开并绑定动作。覆盖不能抹去前一次求值。
export async function namedAction(project: Project, prefix: readonly ts.Statement[], button: ts.JsxElement,
  sites: readonly ComponentSite[]) {
  const [variable, action, extra] = prefix
  check(variable && ts.isVariableStatement(variable) && variable.declarationList.flags & ts.NodeFlags.Const &&
    variable.declarationList.declarations.length === 1, variable ?? button, "需要一个不可改绑的本地选项对象")
  const options = variable.declarationList.declarations[0]!
  check(ts.isIdentifier(options.name) && options.initializer && ts.isObjectLiteralExpression(options.initializer) &&
    options.initializer.properties.length, options, "需要直接声明非空本地选项")
  for (const field of options.initializer.properties) {
    check(ts.isPropertyAssignment(field) && booleanOption(field.name, field.initializer),
      field, "只允许布尔常量选项，覆盖前的表达式也须可核")
  }
  check(action && ts.isFunctionDeclaration(action) && action.name && action.body && !action.asteriskToken &&
    !action.modifiers?.length && !action.parameters.length, action ?? button, "需要本次 setup 内的具名无参动作")
  check(!extra, extra ?? action, "不能忽略其他初始化语句")
  const [statement, other] = action.body.statements
  check(statement && ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression),
    statement ?? action, "动作须直接导航")
  check(!other, other ?? statement, "动作只能执行一次直接导航")

  const props = button.openingElement.attributes.properties
  const spread = props[0]
  check(spread && ts.isJsxSpreadAttribute(spread) && ts.isIdentifier(spread.expression) &&
    await original(project, spread.expression) === options, spread ?? button, "展开须绑定到本次初始化的原对象")
  for (const attr of props.slice(1, -1)) {
    check(ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer) &&
      booleanOption(attr.name, attr.initializer.expression), attr, "只支持显式布尔原值")
  }
  const click = props.at(-1)
  check(click && ts.isJsxAttribute(click) && ts.isIdentifier(click.name) && click.name.text === "onClick" &&
    click.initializer && ts.isJsxExpression(click.initializer) && click.initializer.expression &&
    ts.isIdentifier(click.initializer.expression), click ?? button, "请直接绑定具名点击动作")
  const handler = click.initializer.expression
  check(await original(project, handler) === action, handler, "需绑定到本次声明的具名动作")

  const at = location(button)
  const site = sites.find(s => s.span.file === at.file && s.span.start === at.start && s.span.end === at.end)
  const first = site?.attributes[0]
  check(site && !site.key && site.attributes.length === props.length && first?.kind === "spread" &&
    !first.dynamic && first.properties?.length === options.initializer.properties.length, button, "缺少完整展开与覆盖依据")
  const named = {
    attributes: site.attributes, optionsSpan: location(options.name), initializerSpan: location(options.initializer),
    actionSpan: location(action), actionNameSpan: location(action.name),
  }
  return { handler, click, go: statement.expression, details: { named } }
}
