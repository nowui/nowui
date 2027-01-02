import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { onlyChild, staticLabel } from "./components.js"
import type { FormSite, SourceSpan } from "./facts.js"
import { fieldBinding, formInputs } from "./forms.js"
import { fixedAttributes } from "./lower-list.js"

function at(node: ts.Node, span: SourceSpan) {
  const actual = location(node)
  check(actual.file === span.file && actual.start === span.start && actual.end === span.end,
    node, "表单未绑定本次声明")
}

// 草稿归 Form 所有。正文只能接收本次 onSubmit 快照的原字段。
export async function lowerForm(project: Project, form: ts.JsxElement, site: FormSite,
  value: ts.Identifier, setter: ts.Identifier, read: ts.Identifier) {
  at(form, site.span)
  fixedAttributes(form, ["initialValues", "onSubmit"], "表单只支持直接初值和提交处理器")
  const { initial, submit, fn } = formInputs(form)
  const [column, extra] = site.fields
  if (extra) throw new ApiError(extra.nameSpan, "仅支持一个文本字段")
  check(column?.kind === "text" && column.binding?.editor === "Input", initial, "需要绑定单个文本输入框")
  const field = ts.isObjectLiteralExpression(initial) && initial.properties[0]
  check(field && ts.isPropertyAssignment(field), initial, "需要直接声明字段初值")
  const entry = field.initializer
  check(ts.isStringLiteral(entry) && entry.text.isWellFormed() && !/[\r\n]/.test(entry.text),
    entry, "字段初值须为单行字符串字面量")
  at(field.name, column.nameSpan)
  at(entry, column.valueSpan)

  let item = fn.body
  while (ts.isParenthesizedExpression(item)) item = item.expression
  check(!fn.modifiers?.length && ts.isJsxElement(item), item, "草稿子函数须直接返回字段项")
  at(item, column.binding.itemSpan)
  fixedAttributes(item, ["field", "label"], "字段项只支持直接字段和标签")
  const { receiver, member } = fieldBinding(item)
  const label = staticLabel(item.openingElement.attributes.properties.find(
    (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === "label"), item)
  const editor = onlyChild(item)
  at(editor, column.binding.editorSpan)
  check(ts.isJsxSelfClosingElement(editor) && !editor.attributes.properties.length,
    editor, "表单输入框须直接使用字段的值和名称，不支持附加属性")

  check(ts.isArrowFunction(submit) && !submit.modifiers?.length && submit.parameters.length === 1,
    submit, "提交须用同步单参箭头函数")
  const param = submit.parameters[0]!
  check(ts.isIdentifier(param.name) && !param.initializer && !param.dotDotDotToken && !param.questionToken,
    param, "请直接接收本次提交的快照")
  const call = submit.body
  check(ts.isCallExpression(call) && !call.questionDotToken && !call.typeArguments?.length &&
    ts.isIdentifier(call.expression) && call.arguments.length === 1, call, "提交时须直接调用一次状态更新函数")
  const arg = call.arguments[0]!
  check(ts.isPropertyAccessExpression(arg) && !arg.questionDotToken && ts.isIdentifier(arg.name) &&
    ts.isIdentifier(arg.expression), arg, "请直接读取本次提交快照的字段")
  const [bound, shown, write, invoked, parameter, source, draftField, submittedField] =
    await project.checker.getSymbolAtLocation([value, read, setter, call.expression, param.name, arg.expression, member, arg.name])
  check(bound && shown === bound, read, "正文读取未绑定本次状态")
  check(write && invoked === write, call.expression, "提交须更新本次状态")
  check(parameter && source === parameter, arg.expression, "提交值未取自本次参数")
  // Draft.fields 与 Values 是两个映射类型，核同一初始属性声明，不按同名或同型匹配。
  for (const [symbol, node] of [[draftField, member], [submittedField, arg.name]] as const) {
    check(symbol?.declarations.length === 1 && await symbol.declarations[0]!.resolve() === field,
      node, "须读取本次表单的原字段")
  }

  return { form, item, editor, fields: {
    initialSpan: site.initialSpan, name: column.name, nameSpan: column.nameSpan,
    initial: entry.text, valueSpan: column.valueSpan, submitSpan: site.submitSpan, parameterSpan: location(param.name),
    update: { span: location(call), setterSpan: location(call.expression), argumentSpan: location(arg),
      receiverSpan: location(arg.expression), memberSpan: location(arg.name) },
    callbackSpan: site.callbackSpan, draftSpan: site.draftSpan,
  }, itemFields: {
    fieldSpan: column.binding.fieldSpan, receiverSpan: location(receiver), memberSpan: location(member),
    label: label.value, labelSpan: label.valueSpan,
  } }
}
