import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { check, location } from "./api/source.js"
import { staticLabel } from "./components.js"
import type { StateSite } from "./facts.js"
import { children, imported, inlineAction } from "./lower-navigation.js"
import { stateBindings } from "./lower-state.js"
import { original } from "./pages.js"

function action(fn: ts.Node | undefined, expression: ts.Identifier, prefix: readonly ts.Statement[], confirm: boolean) {
  check(fn && ts.isFunctionDeclaration(fn) && prefix.includes(fn) && fn.name && fn.body &&
    !fn.parameters.length && !fn.modifiers?.length && !fn.asteriskToken && !fn.typeParameters,
    expression, "决定须直接绑定到本次 setup 中的具名无参同步函数")
  const statements = fn.body.statements
  const count = confirm ? 2 : 1
  check(statements.length === count, statements[count] ?? fn.body, confirm ?
    "确认时须依次写入结果并关闭弹窗" : "取消时只能关闭弹窗")
  const writes = statements.map(s => {
    check(ts.isExpressionStatement(s) && ts.isCallExpression(s.expression), s, "只支持直接更新本页状态")
    return s.expression
  })
  return { fn, name: fn.name, writes }
}

function write(call: ts.CallExpression) {
  check(ts.isIdentifier(call.expression) && !call.questionDotToken && !call.typeArguments &&
    call.arguments.length === 1, call, "请直接调用本次状态的更新函数")
  const arg = call.arguments[0]!
  return { setter: call.expression, arg, at: { span: location(call), setterSpan: location(call.expression),
    valueSpan: location(arg) } }
}

function flag(call: ts.CallExpression, value: boolean) {
  const { setter, arg, at } = write(call)
  check(arg.kind === (value ? ts.SyntaxKind.TrueKeyword : ts.SyntaxKind.FalseKeyword),
    arg, value ? "触发时须打开弹窗" : "决定完成时须关闭弹窗")
  return { setter, update: { ...at, value } }
}

// 编写允许异步决定。此处只承接一次打开、确认时先写结果再关闭、取消时仅关闭。
export async function lowerDialog(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  states: readonly [StateSite, StateSite], sdk: string) {
  const [button, text, panel, extra] = children(root)
  check(button && ts.isJsxElement(button), button ?? root, "请直接声明打开弹窗的按钮")
  check(text && ts.isJsxElement(text), text ?? root, "请用 Text 显示决定结果")
  check(panel && ts.isJsxElement(panel) && !extra, extra ?? panel ?? root, "请直接声明一个受控弹窗")
  const [body, tail] = children(panel)
  check(body && ts.isJsxElement(body) && !tail, tail ?? body ?? panel, "弹窗内容只支持一段 Text")
  const [read, more] = text.children
  check(read && ts.isJsxExpression(read) && !read.dotDotDotToken && read.expression && ts.isIdentifier(read.expression) &&
    !more, more ?? read ?? text, "Text 须直接读取本次结果")
  const attrs = new Map<string, ts.JsxAttribute>()
  for (const prop of panel.openingElement.attributes.properties) {
    check(ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && !attrs.has(prop.name.text) &&
      ["open", "title", "onConfirm", "onCancel"].includes(prop.name.text), prop, "只支持展示状态、标题和两个明确决定")
    attrs.set(prop.name.text, prop)
  }
  function binding(name: string) {
    const prop = attrs.get(name)
    const init = prop?.initializer
    check(prop && init && ts.isJsxExpression(init) && init.expression && ts.isIdentifier(init.expression),
      init ?? prop ?? panel!, "请直接绑定 " + name)
    return { prop, id: init.expression }
  }
  const visible = binding("open"), yes = binding("onConfirm"), no = binding("onCancel")
  const title = staticLabel(attrs.get("title"), panel, "弹窗须有非空静态标题")
  const { click, handler, go } = inlineAction(button)
  const start = flag(go, true)
  const confirm = action(await original(project, yes.id), yes.id, prefix, true)
  const cancel = action(await original(project, no.id), no.id, prefix, false)
  const result = write(confirm.writes[0]!)
  check(ts.isStringLiteral(result.arg) && result.arg.text.isWellFormed(), result.arg,
    "确认时须先写入字符串字面量作为结果，再关闭弹窗")
  const finish = flag(confirm.writes[1]!, false), dismiss = flag(cancel.writes[0]!, false)
  const statements = prefix.filter(s => s !== confirm.fn && s !== cancel.fn)
  check(statements.length === 2, statements[2] ?? root, "只能声明展示、结果两个状态和确认、取消两个具名动作")
  const controls = states.map((site, i) => {
    const b = stateBindings(root, [statements[i]!], site)
    check(!b.call.typeArguments && !b.call.questionDotToken && b.initial, b.call, "请直接初始化本页状态")
    return { ...b, initial: b.initial, site }
  })
  const enabled = controls.find(b => b.initial.kind === ts.SyntaxKind.FalseKeyword)
  check(enabled, controls.find(b => !ts.isStringLiteral(b.initial))?.initial ?? visible.id, "弹窗初值须为 false")
  const output = controls.find(b => b !== enabled)!
  check(ts.isStringLiteral(output.initial) && output.initial.text.isWellFormed(), output.initial, "结果初值须为字符串字面量")
  const [open, shown, display, trigger, accept, cancelWrite, stored, readBack, report, update] =
    await project.checker.getSymbolAtLocation([
      enabled.value, visible.id, enabled.setter, start.setter, finish.setter, dismiss.setter,
      output.value, read.expression, output.setter, result.setter,
    ])
  check(open && open === shown, visible.id, "open 须读取本次展示状态")
  check(display && display === trigger, start.setter, "按钮须更新本次展示状态")
  check(display === accept, finish.setter, "确认须关闭本次展示")
  check(display === cancelWrite, dismiss.setter, "取消须关闭本次展示")
  check(stored && stored === readBack, read.expression, "正文须读取本次结果状态")
  check(report && report === update, result.setter, "确认须更新本次结果状态")
  async function init<T extends boolean | string>({ id, site }: typeof output, initial: T) {
    return { span: site.span, importSpan: await imported(project, id, sdk), initial, initialSpan: site.initialSpan,
      bindingSpan: site.bindings[0]!, setterSpan: site.bindings[1]! }
  }
  function event(x: typeof yes, { fn, name }: typeof confirm) {
    return { span: location(x.prop), handlerSpan: location(x.id), declarationSpan: location(fn), nameSpan: location(name) }
  }
  return { open: await init(enabled, false), result: await init(output, output.initial.text),
    button, text, panel, body, trigger: { clickSpan: location(click), handlerSpan: location(handler), update: start.update },
    expressionSpan: location(read.expression), fields: {
      openSpan: location(visible.prop), readSpan: location(visible.id), title: title.value, titleSpan: title.valueSpan,
      confirm: { ...event(yes, confirm), update: { ...result.at, value: result.arg.text }, close: finish.update },
      cancel: { ...event(no, cancel), close: dismiss.update },
    } }
}
