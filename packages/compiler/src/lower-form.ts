import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { onlyChild, staticLabel } from "./components.js"
import type { FormSite, SourceSpan } from "./facts.js"
import { booleanLiteral } from "./literals.js"
import { fieldBinding, formInputs } from "./forms.js"
import { fixedAttributes } from "./lower-list.js"
import { children } from "./lower-navigation.js"

function at(node: ts.Node, span: SourceSpan, message = "表单未绑定本次声明") {
  const actual = location(node)
  check(actual.file === span.file && actual.start === span.start && actual.end === span.end, node, message)
}

// 草稿归 Form 所有。正文只能接收本次 onSubmit 快照的原字段。
export async function lowerForm(project: Project, form: ts.JsxElement, site: FormSite,
  value: ts.Identifier, setter: ts.Identifier, read: ts.Identifier) {
  at(form, site.span)
  fixedAttributes(form, ["initialValues", "onSubmit"], "表单只支持直接初值和提交处理器")
  const { initial, submit, fn } = formInputs(form)
  const [column, extra] = site.fields
  if (extra) throw new ApiError(extra.nameSpan, "仅支持一个字段")
  const toggle = column?.kind === "boolean"
  check(column?.binding?.editor === (toggle ? "Switch" : "Input"), initial, "字段与编辑器不符")
  const field = ts.isObjectLiteralExpression(initial) && initial.properties[0]
  check(field && ts.isPropertyAssignment(field), initial, "需要直接声明字段初值")
  const entry = field.initializer
  let original: string | boolean
  if (toggle) original = booleanLiteral(entry)
  else {
    check(ts.isStringLiteral(entry) && entry.text.isWellFormed() && !/[\r\n]/.test(entry.text),
      entry, "字段初值须为单行字符串字面量")
    original = entry.text
  }
  at(field.name, column.nameSpan)
  at(entry, column.valueSpan)

  let root = fn.body
  while (ts.isParenthesizedExpression(root)) root = root.expression
  check(!fn.modifiers?.length && ts.isJsxElement(root), root, "草稿子函数须直接返回字段项或带提交按钮的 Column")
  let item = root
  let submitter
  if (site.submitter) {
    at(root, site.submitter.columnSpan)
    const [first, button, other] = children(root)
    check(first && ts.isJsxElement(first) && button && ts.isJsxElement(button) && !other,
      other ?? button ?? root, "请在 Column 内依次声明一个字段项和一个提交按钮")
    at(button, site.submitter.buttonSpan, "请将本表单的提交按钮直接放在字段项之后")
    fixedAttributes(button, ["type"], "提交按钮目前只支持显式 type 和静态正文")
    const attr = button.openingElement.attributes.properties[0]!
    const init = ts.isJsxAttribute(attr) && attr.initializer
    const type = init && ts.isJsxExpression(init) ? init.expression : init
    check(type && ts.isStringLiteral(type) && type.text === "submit", type || attr, "请直接使用提交类型字面量")
    at(type, site.submitter.typeSpan)
    submitter = { column: root, button, typeSpan: site.submitter.typeSpan }
    item = first
  }
  check(!toggle || submitter, root.openingElement.tagName, "开关表单须在字段项后显式声明提交按钮")
  at(item, column.binding.itemSpan, "请直接返回字段项，或在 Column 内依次声明字段项和提交按钮")
  fixedAttributes(item, ["field", "label"], "字段项只支持直接字段和标签")
  const { receiver, member } = fieldBinding(item)
  const label = staticLabel(item.openingElement.attributes.properties.find(
    (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === "label"), item)
  const editor = onlyChild(item)
  at(editor, column.binding.editorSpan)
  check(ts.isJsxSelfClosingElement(editor), editor, "请直接使用自闭合的表单编辑器")
  const prop = editor.attributes.properties[0]
  check(!prop, prop ?? editor, "表单编辑器直接使用字段的值和名称，不支持附加属性")

  check(ts.isArrowFunction(submit) && !submit.modifiers?.length && submit.parameters.length === 1,
    submit, "提交须用同步单参箭头函数")
  const param = submit.parameters[0]!
  check(ts.isIdentifier(param.name) && !param.initializer && !param.dotDotDotToken && !param.questionToken,
    param, "请直接接收本次提交的快照")
  const call = submit.body
  check(ts.isCallExpression(call) && !call.questionDotToken && !call.typeArguments?.length &&
    ts.isIdentifier(call.expression) && call.arguments.length === 1, call, "提交时须直接调用一次状态更新函数")
  const argument = call.arguments[0]!
  let arg = argument
  let branches
  if (toggle) {
    check(ts.isConditionalExpression(argument), argument, "请用本次快照字段选择两份直接正文")
    arg = argument.condition
    const branch = (node: ts.Expression) => {
      check(ts.isStringLiteral(node) && node.text.isWellFormed(), node, "两支须为字符串字面量")
      return { value: node.text, valueSpan: location(node) }
    }
    branches = { whenTrue: branch(argument.whenTrue), whenFalse: branch(argument.whenFalse) }
  }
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

  return { form, item, editor, submitter, toggle, fields: {
    initialSpan: site.initialSpan, name: column.name, nameSpan: column.nameSpan,
    initial: original, valueSpan: column.valueSpan, submitSpan: site.submitSpan, parameterSpan: location(param.name),
    update: { span: location(call), setterSpan: location(call.expression), argumentSpan: location(argument),
      receiverSpan: location(arg.expression), memberSpan: location(arg.name) },
    ...(branches && { branches }),
    callbackSpan: site.callbackSpan, draftSpan: site.draftSpan,
  }, itemFields: {
    fieldSpan: column.binding.fieldSpan, receiverSpan: location(receiver), memberSpan: location(member),
    label: label.value, labelSpan: label.valueSpan,
  } }
}
