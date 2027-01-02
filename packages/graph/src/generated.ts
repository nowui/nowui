import { isUtf8 } from "node:buffer"
import { isDeepStrictEqual } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { clientArtifact, hash, parameterRead, stateBinding, stateRead, stateSources, visitLayout, type SourceBasis } from "./artifact.js"
import { moduleFile } from "./assembly.js"
import { count, flag, list, location, only, record, text } from "./evidence.js"
import { ordered, spanKey } from "./locations.js"
import { sourceChanges } from "./source-links.js"

type Basis = SourceBasis & { target: "browser" | "wechat" }
type Site = { kind: string; span: SourceSpan; field?: SourceSpan; readSpan?: SourceSpan }
// 有序的生成链逐项核对。独立的使用点只核每个来源应出现几次。
type FileSites = Site[] | Map<Site, number>
export type GeneratedQuery = { path: string; offset: number } | { span: SourceSpan }
type Expected = {
  sites: Site[]
  files: Map<string, FileSites> | undefined
  layout: boolean
  complete?: boolean
  verify?: (kind: string, index: number, fragment: string, path: string) => void
}
type Position = { path: string; start: number; end: number }
const templates = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "next.config.mjs"])

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("生成位置与本端实际文件或源码用途不符")
}

type Artifact = ReturnType<typeof clientArtifact>

// 生成器标出整个 JSON 字符串。只核这一处名称，不推断邻近模板的写法。
export function matchesLabel(fragment: string, value: string | undefined) {
  if (!fragment.startsWith('"') || !fragment.endsWith('"') || /[<>&\u2028\u2029]/u.test(fragment)) return false
  try { return JSON.parse(fragment) === value } catch { return false }
}

// 浏览器与微信首屏不能原样保留回车。原生页块用字符串表保留该字符。
function checkEditorLabel(fragment: string, value: string) {
  check(!value.includes("\r") && matchesLabel(fragment, value))
}

type DirectEditor = "InputNumber" | "DatePicker" | "TimePicker" | "Switch" | "RadioGroup" | "CheckboxGroup"

function editorSites({ elements, component, same, site }: ReturnType<typeof stateBinding>,
  input: Record<string, unknown>, name: "Input" | DirectEditor) {
  const editor = component(input, name)
  const toggle = name === "Switch"
  const choice = name === "RadioGroup" || name === "CheckboxGroup"
  const setting = (toggle || choice) && input.disabled !== undefined ? record(input.disabled) : undefined
  check(elements[0] && same(elements[0].span, editor.span) && !editor.key &&
    !editor.children.length && editor.attributes.length === (choice ? 4 : 3) + (setting ? 1 : 0))
  const tag = site("input", input.tagSpan), field = site("read", input.readSpan), event = site("event", input.handlerSpan)
  const label = site("accessibilityLabel", input.labelSpan), labelText = text(input.label)
  check(labelText.isWellFormed() && !labelText.includes("\0") && labelText.length + 2 <= label.span.end - label.span.start)
  function attribute(name: string, value: SourceSpan, expected: boolean | "dynamic" = "dynamic") {
    const attr = editor.attributes.find(a => a.kind === "property" && a.name === name)
    check(attr?.kind === "property" && attr.value === expected && !attr.uncertain && !attr.overriddenBy &&
      same(attr.valueSpan, value))
    return attr
  }
  check(same(attribute(toggle ? "checked" : "value", field.span).span, toggle ? input.checkedSpan : input.valueSpan) &&
    same(attribute("onChange", event.span).span, input.changeSpan))
  if (choice) attribute("options", location(input.optionsSpan))
  const labelAttr = attribute("accessibilityLabel", label.span)
  check(labelAttr.nameSpan.start === labelAttr.span.start && labelAttr.nameSpan.end < label.span.start &&
    labelAttr.nameSpan.end - labelAttr.nameSpan.start === labelAttr.name.length)
  let disabled
  if (setting) {
    only(setting, ["value", "span", "valueSpan"])
    disabled = site("disabled", setting.valueSpan)
    check(same(attribute("disabled", disabled.span, flag(setting.value)).span, setting.span))
  }
  return { input: tag, field, event, label, disabled }
}

// 输入与回显读取同一状态。写入的实参另指本次回调形参，即使它与外层状态同名。
export function inputSources(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>,
  state: Record<string, unknown>) {
  const input = record(state.input), update = record(input.update)
  const binding = stateRead(artifact, page, body, state, 1)
  const { init, initial, read, readBound, elements, bound, same, site, setter } = binding
  check(state.button === undefined && state.initial === "" && initial.span.end === initial.span.start + 2 &&
    elements.length === 2)
  const { input: tag, field, event, label } = editorSites(binding, input, "Input")
  const parameter = site("parameter", input.parameterSpan), argument = site("argument", update.argumentSpan)
  const write = setter(event.span, update, argument.span)
  check(event.span.file === parameter.span.file && event.span.start <= parameter.span.start &&
    parameter.span.end < write.span.start)
  const declaration = artifact.target(argument.span)
  check(declaration && same(declaration.span, parameter.span) && readBound &&
    bound(field.span, state.bindingSpan) && bound(write.span, state.setterSpan))
  return { init, initial, input: tag, label, field, event, parameter, write, argument, read }
}

function uses(entries: Site[]) {
  const counts = new Map<Site, number>()
  for (const site of entries) counts.set(site, (counts.get(site) ?? 0) + 1)
  return counts
}

function inputFiles(artifact: Artifact, web: boolean, page: Record<string, unknown>, body: Record<string, unknown>,
  state: Record<string, unknown>): Expected {
  const { init, initial, input, label, field, event, parameter, write, argument, read } =
    inputSources(artifact, page, body, state)
  const labelText = text(record(state.input).label)
  // 同一箭头的处理函数和控件绑定各出现一次。微信分文件核，不能用一侧的两次记录补另一侧。
  const script = [init, initial, label, event, parameter, write, argument]
  const view = [input, field, event, read]
  const sites = [...new Set([...script, ...view])]
  const files = new Map<string, FileSites>()
  if (web) {
    files.set("app/Editor.jsx", uses([...script, ...view]))
    for (const path of ["app/page.jsx", "app/layout.jsx", "app/base.css"]) files.set(path, [])
  } else {
    files.set("pages/home/index.js", uses(script))
    files.set("pages/home/index.wxml", uses(view))
    for (const path of ["app.js", "app.json", "app.wxss", "pages/home/index.json"]) files.set(path, [])
  }
  return { sites, files, layout: false, complete: true,
    verify(kind, _index, fragment) {
      if (kind === "accessibilityLabel") checkEditorLabel(fragment, labelText)
    } }
}

// 对齐生成器 navigation::segment。只用计划的入口路由选择一份页面文件。
function browserPage(address: string) {
  if (address === "/") return "app/page.jsx"
  check(/^\/[a-z][a-z0-9]{0,62}$/u.test(address) &&
    !/^\/(?:api|app|pages|page|route|layout|action|index|public|static|con|prn|aux|nul|(?:com|lpt)[1-9])$/u.test(address))
  return "app" + address + "/page.jsx"
}

// 直接使用 setter 的控件没有额外的回调形参、调用或正文回显。
function directEditor(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>,
  state: Record<string, unknown>, name: DirectEditor, literal?: string) {
  const input = record(state.input)
  const binding = stateBinding(artifact, page, body, state)
  const { init, initial, bound, same } = binding
  const editor = editorSites(binding, input, name)
  check(binding.elements.length === 1 && (literal === undefined || initial.span.end - initial.span.start === literal.length) &&
    input.update === undefined && input.parameterSpan === undefined &&
    bound(editor.field.span, state.bindingSpan) && bound(editor.event.span, state.setterSpan))
  check(artifact.bindings(location(page.pathSpan)).some(b => b.kind === "clientPage" && b.page.route &&
    same(b.page.declaration, page.declaration) && same(b.page.route.pathSpan, page.pathSpan)))
  return { init, initial, ...editor }
}

export function numberSources(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>,
  state: Record<string, unknown>) {
  const sites = directEditor(artifact, page, body, state, "InputNumber", "null")
  // 实现清单由同次编译和受信装配核准。这里只核计划中的来源和本次文件映射。
  check(/^[a-f0-9]{64}$/u.test(text(state.coreDigest)))
  for (const span of [state.coreSpan, state.typeSpan, state.decimalSpan]) artifact.checkSpan(location(span))
  return sites
}

function numberFiles(artifact: Artifact, root: Record<string, unknown>, body: Record<string, unknown>): Expected {
  const state = record(body.numberInput), labelText = text(record(state.input).label)
  const { init, initial, input, field, event, label } = numberSources(artifact, record(root.page), body, state)
  const sites = [init, initial, label, field, event, input]
  const files = new Map<string, FileSites>([["app/Editor.jsx", uses(sites)]])
  for (const path of [browserPage(text(root.address)), "app/layout.jsx", "app/base.css", "app/core/dist/parse.js",
    "app/core/dist/decimal.js", "app/ui/editor.mjs", "app/ui/number.mjs", "app/web/number.mjs"]) files.set(path, [])
  return { sites, files, layout: false, complete: true, verify(kind, _index, fragment) {
    if (kind === "accessibilityLabel") checkEditorLabel(fragment, labelText)
    if (kind === "initial") check(fragment === "null")
  } }
}

// 规范值由本次受检计划给出。编写事实只证明调用来源，守卫和初值必须仍指向同一解析结果。
export function pickerSources(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>) {
  const state = record(body.pickerInput), parse = record(state.parse)
  const { name, span, receiverSpan, methodSpan, via } = parse
  check(name === "DateOnly" || name === "TimeOnly")
  const call = artifact.bindings(location(span)).find(b => b.kind === "clientCoreParse")
  check(call && call.digest === state.coreDigest && call.parse.via.length === 1 &&
    isDeepStrictEqual(call.parse, { name, span, receiverSpan, methodSpan, via }))
  const setup = location(page.setupSpan)
  const editor = directEditor(artifact, page, body, state,
    name === "DateOnly" ? "DatePicker" : "TimePicker")
  const { init, initial } = editor
  const result = location(parse.resultSpan), guard = location(parse.guardSpan)
  const test = location(parse.guardReceiverSpan), value = location(parse.initialReceiverSpan)
  const literal = { kind: "literal", span: location(parse.literalSpan) }
  check(setup.file === result.file && setup.start < result.start && init.span.end < setup.end &&
    ordered(result, call.parse.span, guard, location(state.bindingSpan), init.span) &&
    ordered(call.parse.methodSpan, literal.span) && literal.span.end < call.parse.span.end &&
    guard.file === test.file && guard.start < test.start && test.end < guard.end &&
    initial.span.file === value.file && initial.span.start === value.start && value.end < initial.span.end)
  const checked = artifact.target(test), read = artifact.target(value)
  check(checked && checked.id === read?.id && spanKey(checked.span) === spanKey(result))
  return { ...editor, literal }
}

function pickerFiles(artifact: Artifact, root: Record<string, unknown>, body: Record<string, unknown>): Expected {
  const state = record(body.pickerInput), parse = record(state.parse)
  const { label, literal, initial, init, field, event, input } = pickerSources(artifact, record(root.page), body)
  const sites = [label, literal, initial, init, field, event, input]
  const files = new Map<string, FileSites>([["app/Editor.jsx", sites]])
  for (const path of [browserPage(text(root.address)), "app/layout.jsx", "app/base.css", "app/core/dist/parse.js",
    "app/core/dist/time.js", "app/ui/dialog.mjs", "app/ui/time.mjs", "app/web/dialog.mjs", "app/web/picker.mjs"]) {
    files.set(path, [])
  }
  return { sites, files, layout: false, complete: true, verify(kind, _index, fragment) {
    if (kind === "accessibilityLabel") checkEditorLabel(fragment, text(record(state.input).label))
    if (kind === "literal") check(matchesLabel(fragment, text(parse.literal)))
    if (kind === "initial") check(matchesLabel(fragment, text(state.initial)))
  } }
}

// 开关直接使用同次布尔状态的两个绑定。省略 disabled 时不补来源。
export function switchSources(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>) {
  const state = record(body.switchInput)
  only(state, ["span", "importSpan", "initial", "initialSpan", "bindingSpan", "setterSpan", "input"])
  only(record(state.input), ["span", "tagSpan", "importSpan", "label", "labelSpan", "checkedSpan", "readSpan",
    "changeSpan", "handlerSpan", "disabled"])
  return directEditor(artifact, page, body, state, "Switch", String(flag(state.initial)))
}

function switchFiles(artifact: Artifact, root: Record<string, unknown>, body: Record<string, unknown>): Expected {
  check(root.address === "/")
  const state = record(body.switchInput), input = record(state.input)
  const editor = switchSources(artifact, record(root.page), body)
  const { init, initial, input: tag, field, event, label } = editor
  const sites = [init, initial, tag, label, field]
  if (editor.disabled) sites.push(editor.disabled)
  sites.push(event)
  const files = new Map<string, FileSites>([["app/Editor.jsx", uses(sites)]])
  for (const path of ["app/page.jsx", "app/layout.jsx", "app/base.css"]) files.set(path, [])
  return { sites, files, layout: false, complete: true, verify(kind, _index, fragment) {
    if (kind === "accessibilityLabel") checkEditorLabel(fragment, text(input.label))
    if (kind === "initial") check(fragment === String(state.initial))
    if (kind === "disabled") check(fragment === String(record(input.disabled).value))
  } }
}

// 原键只用来连接本组的候选与初值。两者各有自己的顺序和位置。
export function choiceSources(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>) {
  const state = record(body.choiceInput), input = record(state.input)
  only(state, ["span", "importSpan", "initial", "initialSpan", "bindingSpan", "setterSpan", "input"])
  only(input, ["span", "tagSpan", "importSpan", "kind", "label", "labelSpan", "valueSpan", "readSpan",
    "changeSpan", "handlerSpan", "disabled", "optionsSpan", "optionsBindingSpan", "arraySpan", "options"])
  const radio = input.kind === "radio"
  check(radio || input.kind === "checkbox")
  const editor = directEditor(artifact, page, body, state, radio ? "RadioGroup" : "CheckboxGroup")
  const { init, initial } = editor
  function inside(outer: SourceSpan, inner: SourceSpan) {
    return outer.file === inner.file && outer.start < inner.start && inner.start < inner.end && inner.end < outer.end
  }
  const options = { kind: "options", span: location(input.optionsSpan) }
  const array = location(input.arraySpan)
  artifact.checkSpan(array)
  if (input.optionsBindingSpan === undefined) check(spanKey(options.span) === spanKey(array))
  else {
    const decl = artifact.target(options.span)
    check(decl && spanKey(decl.span) === spanKey(location(input.optionsBindingSpan)) &&
      inside(location(page.setupSpan), decl.span) && ordered(decl.span, array, location(page.renderSpan)) &&
      (array.end < location(state.bindingSpan).start || init.span.end < decl.span.start))
  }

  const items = list(input.options), chosen = list(state.initial)
  check(array.end - array.start >= 2 && initial.span.end - initial.span.start >= 2)
  check(items.length <= 509 && chosen.length <= items.length && (!radio || chosen.length === 1))
  const keys = new Set<string>(), selected = new Map<string, SourceSpan>()
  let bytes = Buffer.byteLength(text(input.label))
  function literal(span: SourceSpan, value: unknown) {
    check(typeof value === "string" && value.length && value.isWellFormed() && value.length + 2 <= span.end - span.start)
    bytes += Buffer.byteLength(value)
    return value
  }
  let end = array.start
  const choices = items.map(raw => {
    const item = record(raw)
    only(item, ["span", "key", "keySpan", "label", "labelSpan"])
    const span = location(item.span), key = location(item.keySpan), name = location(item.labelSpan)
    check(end < span.start && inside(array, span) && inside(span, key) && inside(span, name) &&
      (ordered(key, name) || ordered(name, key)))
    end = span.end
    const value = literal(key, item.key)
    check(!keys.has(value))
    keys.add(value)
    const caption = literal(name, text(item.label))
    check(!caption.includes("\0"))
    return { span, key: value, keySpan: key, label: caption, labelSpan: name }
  })
  end = initial.span.start
  for (const raw of chosen) {
    const item = record(raw), span = location(item.span)
    only(item, ["key", "span"])
    check(radio ? spanKey(span) === spanKey(initial.span) : end < span.start && inside(initial.span, span))
    const key = literal(span, item.key)
    check(keys.delete(key))
    selected.set(key, span)
    end = span.end
  }
  check(bytes <= 49152)
  return { ...editor, options, choices, selected }
}

function choiceFiles(artifact: Artifact, root: Record<string, unknown>, body: Record<string, unknown>): Expected {
  check(root.address === "/")
  const input = record(record(body.choiceInput).input)
  const { init, initial, input: tag, field, event, label, disabled, options, choices, selected } =
    choiceSources(artifact, record(root.page), body)
  const sites = [tag, label], values = new Map<Site, string>()
  function mark(kind: string, span: SourceSpan, value: string) {
    const site = { kind, span }
    sites.push(site)
    values.set(site, value)
  }
  for (const item of choices) {
    check(!item.label.includes("\r"))
    mark("optionKey", item.keySpan, item.key)
    mark("optionLabel", item.labelSpan, item.label)
  }
  sites.push(init)
  if (!selected.size) sites.push(initial)
  for (const [key, span] of selected) mark("initial", span, key)
  if (disabled) sites.push(disabled)
  sites.push(field, options, event)

  const files = new Map<string, FileSites>([["app/Editor.jsx", sites]])
  for (const path of ["app/page.jsx", "app/layout.jsx", "app/base.css", "app/Choices.jsx", "app/ui/selection.mjs"]) {
    files.set(path, [])
  }
  return { sites, files, layout: false, complete: true, verify(kind, index, fragment) {
    if (kind === "input") check(matchesLabel(fragment, text(input.kind)))
    if (kind === "accessibilityLabel") checkEditorLabel(fragment, text(input.label))
    if (kind === "disabled") check(fragment === String(record(input.disabled).value))
    if (kind === "initial" && !selected.size) check(fragment === "[]")
    const value = values.get(sites[index]!)
    if (value !== undefined) check(matchesLabel(fragment, value))
  } }
}

// 草稿和已交正文各有自己的初值。两次成员读取指向同一字段，接收者分别属于草稿和提交参数。
export function formSources(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>,
  state: Record<string, unknown>) {
  const form = record(state.form), update = record(form.update), item = record(form.item)
  const toggle = form.branches !== undefined, editorName = toggle ? "Switch" : "Input"
  const input = record(toggle ? item.switch : item.input)
  const tag = ["span", "tagSpan", "importSpan"]
  only(state, ["span", "importSpan", "initial", "initialSpan", "bindingSpan", "setterSpan", "text", "form"])
  only(record(state.text), [...tag, "expressionSpan"])
  only(form, [...tag, "initialSpan", "name", "nameSpan", "initial", "valueSpan", "submitSpan",
    "parameterSpan", "update", "callbackSpan", "draftSpan", "item", "submitter", "branches"])
  only(update, ["span", "setterSpan", "argumentSpan", "receiverSpan", "memberSpan"])
  only(item, [...tag, "fieldSpan", "receiverSpan", "memberSpan", "label", "labelSpan", toggle ? "switch" : "input"])
  only(input, tag)
  const { init, initial, read, readBound, elements, component, same, bound, site, setter } =
    stateRead(artifact, page, body, state, 1)
  const group = component(form, "Form"), entry = component(item, "FormItem"), editor = component(input, editorName)
  check(readBound && elements.length === 2 && same(elements[0]!.span, group.span) &&
    !group.key && !entry.key && !editor.key && group.attributes.length === 2 && entry.attributes.length === 2 &&
    !editor.attributes.length && !editor.children.length)
  const fields = artifact.bindings(group.tagSpan).filter(b => b.kind === "clientFormField")
  const selected = fields[0]
  check(fields.length === 1 && selected && selected.field.name === form.name &&
    selected.field.kind === (toggle ? "boolean" : "text"))
  const { field, form: owner } = selected
  const binding = field.binding
  check(binding?.editor === editorName && same(binding.itemSpan, entry.span) && same(binding.editorSpan, editor.span) &&
    same(binding.fieldSpan, item.fieldSpan) && same(field.nameSpan, form.nameSpan) && same(field.valueSpan, form.valueSpan) &&
    same(owner.span, group.span) && same(owner.initialSpan, form.initialSpan) && same(owner.submitSpan, form.submitSpan) &&
    same(owner.callbackSpan, form.callbackSpan) && same(owner.draftSpan, form.draftSpan))
  const label = site("label", item.labelSpan)
  check(entry.attributes.some(a => a.kind === "property" && a.name === "label" && a.value === "dynamic" &&
    same(a.valueSpan, label.span)))
  const parameter = site("parameter", form.parameterSpan), argument = location(update.argumentSpan)
  const write = setter(owner.submitSpan, update, argument)
  check(parameter.span.file === owner.span.file && owner.submitSpan.start <= parameter.span.start &&
    parameter.span.end < write.span.start && bound(write.span, state.setterSpan))
  function access(use: Record<string, unknown>, outer: SourceSpan, declaration: SourceSpan) {
    const receiver = location(use.receiverSpan), member = location(use.memberSpan)
    const from = artifact.target(receiver), to = artifact.target(member)
    check(from && to && same(from.span, declaration) && same(to.span, field.nameSpan) &&
      outer.file === receiver.file && outer.file === member.file && outer.start === receiver.start &&
      receiver.end < member.start)
    return member.end
  }
  check(access(item, binding.fieldSpan, owner.draftSpan) === binding.fieldSpan.end)
  const memberEnd = access(update, argument, parameter.span)
  function quoted(value: unknown, span: SourceSpan) {
    check(typeof value === "string" && value.isWellFormed() && !value.includes("\0") &&
      value.length + 2 <= span.end - span.start)
    return value
  }
  // 开关只在提交时按该字段选取正文。即使两支同文，仍须保留各自的原位。
  function branch(kind: "whenTrue" | "whenFalse", raw: unknown) {
    const part = record(raw), source = site(kind, part.valueSpan)
    only(part, ["value", "valueSpan"])
    return { source, value: quoted(part.value, source.span) }
  }
  let branches
  const draft = toggle ? flag(form.initial) : quoted(form.initial, field.valueSpan)
  if (typeof draft === "boolean") {
    check(owner.submitter && field.valueSpan.end - field.valueSpan.start === String(draft).length)
    const pair = record(form.branches)
    only(pair, ["whenTrue", "whenFalse"])
    const yes = branch("whenTrue", pair.whenTrue), no = branch("whenFalse", pair.whenFalse)
    const a = yes.source.span, b = no.source.span
    check(a.file === argument.file && b.file === argument.file && memberEnd < a.start &&
      a.end < b.start && b.end === argument.end)
    branches = [yes, no]
  } else check(memberEnd === argument.end && !/[\r\n]/u.test(draft))
  // 旧表单的隐藏按钮没有源码位置。只有本表单明确选用时，才核对同列的字段项与提交按钮。
  check((form.submitter !== undefined) === (owner.submitter !== undefined))
  let actionSites
  if (owner.submitter) {
    const submitter = record(form.submitter), container = record(submitter.column), button = record(submitter.button)
    only(submitter, ["column", "button"])
    only(container, tag)
    only(button, [...tag, "typeSpan", "value", "valueSpan"])
    const column = component(container, "Column"), action = component(button, "Button")
    const children = column.children.filter(c => c.kind !== "text")
    const type = action.attributes[0], caption = action.children[0]
    check(same(owner.submitter.columnSpan, column.span) && same(owner.submitter.buttonSpan, action.span) &&
      same(owner.submitter.typeSpan, button.typeSpan) && !column.key && !column.attributes.length &&
      children.length === 2 && children[0]?.kind === "element" && same(children[0].span, entry.span) &&
      children[1]?.kind === "element" && same(children[1].span, action.span) &&
      !action.key && action.attributes.length === 1 && type?.kind === "property" && type.name === "type" &&
      same(type.valueSpan, button.typeSpan) && action.children.length === 1 && caption?.kind === "text" &&
      same(caption.span, button.valueSpan))
    const value = text(button.value)
    check(value.isWellFormed() && !/[\0\r\n]/u.test(value) && value.length === caption.span.end - caption.span.start)
    actionSites = { column: site("column", column.tagSpan), button: site("button", action.tagSpan),
      type: site("submitType", type.valueSpan), caption: site("text", caption.span), value }
  }
  return { init, initial, form: site("form", group.tagSpan), fieldName: site("fieldName", field.nameSpan),
    fieldInitial: site("fieldInitial", field.valueSpan), event: site("event", owner.submitSpan), parameter, write,
    receiver: site("receiver", update.receiverSpan), argument: site("argument", update.memberSpan),
    item: site("item", entry.tagSpan), draftField: site("field", binding.fieldSpan), label, input: site("input", editor.tagSpan),
    submitter: actionSites, read, name: field.name, draft, branches, initialText: quoted(state.initial, initial.span),
    labelText: quoted(text(item.label), label.span) }
}

function formFiles(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>,
  state: Record<string, unknown>): Expected {
  const f = formSources(artifact, page, body, state), action = f.submitter
  const sites = [f.fieldName, f.fieldInitial, f.init, f.initial, f.parameter, f.write, f.receiver, f.argument]
  const literals = new Map<string, string | boolean>([["fieldName", f.name], ["argument", f.name], ["initial", f.initialText],
    ["fieldInitial", f.draft], ["label", f.labelText]])
  for (const { source, value } of f.branches ?? []) {
    sites.push(source)
    literals.set(source.kind, value)
  }
  sites.push(f.form)
  if (action) sites.push(action.column)
  sites.push(f.item, f.label, f.input)
  if (action) {
    sites.push(action.button, action.type, action.caption)
    literals.set("submitType", "submit")
    literals.set("text", action.value)
  }
  sites.push(f.read)
  const files = new Map<string, FileSites>([["app/Editor.jsx", sites]])
  // 按受信映射中的草稿入口选整套依赖。旧版缺数值模块不能视作新版。
  const draft = "app/ui/draft.mjs"
  const modules = list(artifact.map.files).some(file => record(file).path === draft)
    ? [draft] : ["app/ui/form.mjs", "app/ui/number.mjs"]
  for (const path of ["app/page.jsx", "app/layout.jsx", "app/base.css", "app/ui/editor.mjs",
    "app/web/form.mjs", ...modules]) files.set(path, [])
  return { sites, files, layout: false, complete: true, verify(kind, _index, fragment) {
    const value = literals.get(kind)
    // 两支只出现在提交函数的 JS 字符串中，首屏的 HTML 换行规则不适用。
    if (typeof value === "boolean") check(fragment === String(value))
    else if (kind === "whenTrue" || kind === "whenFalse") check(matchesLabel(fragment, value))
    else if (value !== undefined) checkEditorLabel(fragment, value)
  } }
}

function stateFiles(artifact: Artifact, web: boolean, page: Record<string, unknown>, body: Record<string, unknown>) {
  const state = record(body.state)
  if (state.form !== undefined) return formFiles(artifact, page, body, state)
  if (state.input !== undefined) return inputFiles(artifact, web, page, body, state)
  const { init, initial, read, event, write, value, caption, readBound, writeBound } = stateSources(artifact, page, body)
  check(readBound && writeBound)
  const files = new Map<string, Site[]>()
  if (web) files.set("app/Action.jsx", [init, initial, event, write, value, read, event, caption])
  else {
    files.set("pages/home/index.js", [init, initial, caption, event, value, write])
    files.set("pages/home/index.wxml", [read, event, caption])
  }
  return { sites: [init, initial, read, event, write, value, caption], files, layout: false }
}

// 同一展示状态有三处写入。两个关闭动作还须分别属于实际绑定的具名函数。
export function dialogSources(artifact: Artifact, page: Record<string, unknown>, body: Record<string, unknown>) {
  const dialog = record(body.dialog), open = record(dialog.open), result = record(dialog.result)
  const button = record(dialog.button), trigger = record(button.update), output = record(dialog.text)
  const panel = record(dialog.panel), content = record(panel.text)
  const confirm = record(panel.confirm), cancel = record(panel.cancel), change = record(confirm.update)
  const finish = record(confirm.close), dismiss = record(cancel.close)
  artifact.prepare([page.declaration, body.tagSpan, open.importSpan, result.importSpan, open.span, result.span,
    button.tagSpan, output.tagSpan, panel.tagSpan, content.tagSpan, panel.readSpan, output.expressionSpan,
    trigger.setterSpan, confirm.handlerSpan, cancel.handlerSpan, change.setterSpan, finish.setterSpan,
    dismiss.setterSpan].map(location))
  const control = stateBinding(artifact, page, body, open)
  const display = stateRead(artifact, page, body, { ...result, text: output }, 1)
  const { site, component, same, bound, elements } = control
  const start = component(button, "Button"), box = component(panel, "Dialog")
  const title = site("title", panel.titleSpan), visible = site("read", panel.readSpan)
  const caption = site("text", button.valueSpan), message = site("text", content.valueSpan)
  const event = site("event", button.handlerSpan)
  check(cancel.update === undefined && open.initial === false && trigger.value === true &&
    finish.value === false && dismiss.value === false && typeof result.initial === "string" && typeof change.value === "string")
  check(start.attributes.length === 1 && box.attributes.length === 4 &&
    display.readBound && bound(visible.span, open.bindingSpan) && elements.length === 3 &&
    same(elements[0]!.span, start.span) && same(elements[2]!.span, box.span) &&
    isDeepStrictEqual(start.children, [{ kind: "text", span: caption.span }]) &&
    isDeepStrictEqual(box.children.filter(c => c.kind !== "text"), [{ kind: "element", span: content.span }]) &&
    isDeepStrictEqual(component(content, "Text").children, [{ kind: "text", span: message.span }]))
  function attribute(at: typeof box, name: string, value: unknown, whole?: unknown) {
    check(at.attributes.some(a => a.kind === "property" && !a.uncertain && !a.overriddenBy && a.name === name &&
      a.valueSpan && same(a.valueSpan, value) && (whole === undefined || same(a.span, whole))))
  }
  attribute(start, "onClick", event.span, button.clickSpan)
  attribute(box, "open", visible.span, panel.openSpan)
  attribute(box, "title", title.span)
  const showValue = site("value", trigger.valueSpan), show = display.setter(event.span, trigger, showValue.span)
  check(bound(show.span, open.setterSpan))

  const setup = location(page.setupSpan), render = location(page.renderSpan)
  function decision(raw: Record<string, unknown>, yes: boolean) {
    const handler = site(yes ? "confirm" : "cancel", raw.handlerSpan)
    attribute(box, yes ? "onConfirm" : "onCancel", handler.span, raw.span)
    const name = location(raw.nameSpan), declaration = location(raw.declarationSpan)
    const target = artifact.target(handler.span)
    check(target && same(name, target.span) && setup.file === declaration.file && setup.start < declaration.start &&
      ordered(declaration, render) && name.file === declaration.file && declaration.start < name.start)
    return { handler, name, declaration }
  }
  const yes = decision(confirm, true), no = decision(cancel, false)
  check(ordered(yes.declaration, no.declaration) || ordered(no.declaration, yes.declaration))
  function write(action: typeof yes, data: Record<string, unknown>, state: typeof control, setter: unknown) {
    const call = location(data.span), update = site("update", data.setterSpan), value = site("value", data.valueSpan)
    check(ordered(action.name, call) && call.end < action.declaration.end && call.start === update.span.start &&
      call.file === update.span.file && ordered(update.span, value.span) && value.span.end < call.end &&
      state.bound(update.span, setter))
    return { call, update, value }
  }
  const commit = write(yes, change, display, result.setterSpan)
  const accept = write(yes, finish, control, open.setterSpan), reject = write(no, dismiss, control, open.setterSpan)
  check(ordered(commit.call, accept.call))
  const words = new Map<Site, string>([[display.initial, result.initial], [caption, text(button.value)],
    [title, text(panel.title)], [message, text(content.value)], [commit.value, change.value]])
  check([...words.values()].every(word => word.isWellFormed() && !word.includes("\0")))
  const flags = new Map<Site, boolean>([[control.initial, false], [showValue, true],
    [accept.value, false], [reject.value, false]])
  return { states: [control.init, control.initial, display.init, display.initial], tag: site("button", button.tagSpan),
    caption, event, trigger: [show, showValue], read: display.read, panel: site("dialog", panel.tagSpan),
    visible, title, message, yes, no, confirm: [commit.update, commit.value, accept.update, accept.value],
    cancel: [reject.update, reject.value], words, flags }
}

function dialogFiles(artifact: Artifact, root: Record<string, unknown>, body: Record<string, unknown>): Expected {
  check(root.address === "/")
  const d = dialogSources(artifact, record(root.page), body)
  // 打开按钮的定义与使用共用原箭头。具名决定分别标出声明和本次使用。
  const sequence = [...d.states, d.event, ...d.trigger, { kind: "event", span: d.yes.name }, ...d.confirm,
    { kind: "event", span: d.no.name }, ...d.cancel, d.visible, { kind: "event", span: d.yes.handler.span },
    { kind: "event", span: d.no.handler.span }, d.tag, d.event, d.caption, d.read, d.panel, d.title, d.message]
  const files = new Map<string, FileSites>([["app/Editor.jsx", sequence]])
  for (const path of ["app/page.jsx", "app/layout.jsx", "app/base.css",
    "app/ui/dialog.mjs", "app/web/dialog.mjs"]) files.set(path, [])
  return { sites: [...new Set(sequence)], files, layout: false, complete: true, verify(_kind, index, fragment) {
    const at = sequence[index]!, bit = d.flags.get(at), phrase = d.words.get(at)
    if (bit !== undefined) check(fragment === String(bit))
    if (phrase !== undefined) {
      if (at.kind === "value") check(matchesLabel(fragment, phrase))
      else checkEditorLabel(fragment, phrase)
    }
  } }
}

// 事件位置仍在组件中，不代表更正后的引用仍指向原处理函数。
function navigationEvent({ bindings, checkSpan }: Artifact, button: Record<string, unknown>, call: SourceSpan) {
  const span = location(button.handlerSpan), sites = bindings(span)
  const options = button.named !== undefined && record(button.named).attributes !== undefined
  check(sites.some(b => b.kind === "clientComponent" && b.component.origin.kind === "sdk" &&
    b.component.name === "Button" && spanKey(b.component.tagSpan) === spanKey(location(button.tagSpan)) &&
    (options || b.component.attributes.length === 1) && b.component.attributes.some(a =>
      a.kind === "property" && a.name === "onClick" && !a.overriddenBy && !a.uncertain &&
      spanKey(a.span) === spanKey(location(button.clickSpan)) && spanKey(a.valueSpan) === spanKey(span))))
  if (button.named === undefined) {
    check(call.file === span.file && span.start <= call.start && call.end <= span.end)
  } else {
    const named = record(button.named)
    const action = location(named.actionSpan), name = location(named.actionNameSpan)
    checkSpan(action)
    check(action.file === span.file && action.file === name.file && action.file === call.file &&
      action.start <= name.start && name.end <= call.start && call.end <= action.end && action.end <= span.start)
    const declarations = bindings(name).filter(b => b.kind === "declaration")
    const refs = sites.filter(b => b.kind === "reference" || b.kind === "missing-declaration")
    check(declarations.length === 1 && declarations[0]?.kind === "declaration" &&
      refs.length === 1 && refs[0]?.kind === "reference" && refs[0].declaration.id === declarations[0].declaration.id)
  }
  return { event: { kind: "event", span }, options }
}

// 展开前项保留在原组件。只给本次生效、且能核回原展开对象的布尔值标记生成位置。
function navigationFiles(artifact: Artifact, web: boolean, button: Record<string, unknown>,
  target: Record<string, unknown>, sites: Site[]): Expected {
  const named = record(button.named)
  const { attributes } = artifact.component(button, "Button")
  const spread = attributes[0]
  check(isDeepStrictEqual(attributes, named.attributes) && spread?.kind === "spread" && !spread.dynamic &&
    spread.properties?.length && isDeepStrictEqual(artifact.target(spread.valueSpan)?.span, location(named.optionsSpan)))
  const [label, event, navigation, argument, value, parameter, read] = sites
  check(sites.length === 7 && label && event && navigation && argument && value && parameter && read)
  const values = new Map<string, boolean>()
  for (const attr of attributes) {
    for (const property of attr.kind === "property" ? [attr] : attr.properties ?? []) {
      const { name, value, valueSpan, overriddenBy } = property
      if (name === "onClick" || overriddenBy) continue
      check(!property.uncertain && (name === "disabled" || name === "loading") && typeof value === "boolean")
      sites.push({ kind: name, span: valueSpan })
      values.set(name, value)
    }
  }
  check(values.size)
  // 保护和渲染分别读禁用值。微信的初值和模板由不同文件提供。
  const guard = sites.filter(s => s.kind === "disabled")
  const flags = [...guard, ...sites.filter(s => s.kind === "loading")]
  const files = new Map<string, FileSites>()
  if (web) {
    files.set("app/Action.jsx", [event, ...guard, navigation, argument, value, ...flags, event, label])
    files.set(browserPage(text(target.address)), uses([parameter, parameter, read]))
  } else {
    files.set("pages/home/index.js", [...flags, label, event, ...guard, navigation, argument, value])
    files.set("pages/home/index.wxml", [...flags, event, label])
    const page = text(target.route).slice(1) + "/index."
    files.set(page + "js", uses([parameter, parameter, read]))
    files.set(page + "wxml", [read])
  }
  return { sites, files, layout: false, verify(kind, index, fragment, path) {
    if (!values.has(kind)) return
    if (web || path === "pages/home/index.js" && index < flags.length) check(fragment === String(values.get(kind)))
  } }
}

// 只登记受检 IR 和同版图共同支持的来源。一次事件可同时出现在方法和模板绑定中。
function sources(artifact: Artifact, web: boolean): Expected {
  const { plan, bindings } = artifact
  const root = record(web ? plan.document : plan.root)
  const body = record(web ? root.body : root.content)
  if (body.dialog !== undefined) return dialogFiles(artifact, root, body)
  if (body.numberInput !== undefined) return numberFiles(artifact, root, body)
  if (body.pickerInput !== undefined) return pickerFiles(artifact, root, body)
  if (body.switchInput !== undefined) return switchFiles(artifact, root, body)
  if (body.choiceInput !== undefined) return choiceFiles(artifact, root, body)
  if (body.state !== undefined) return stateFiles(artifact, web, record(root.page), body)
  const result: Site[] = []
  function component(kind: string, source: unknown, node: Record<string, unknown>, name: string) {
    const span = location(source)
    check(bindings(span).some(b => b.kind === "clientComponent" && b.component.origin.kind === "sdk" &&
      b.component.name === name && spanKey(b.component.tagSpan) === spanKey(location(node.tagSpan)) &&
      (!body.layout || spanKey(b.component.origin.importSpan) === spanKey(location(node.importSpan)) &&
        spanKey(b.component.span) === spanKey(location(node.span)))))
    result.push({ kind, span })
  }
  if (body.layout) {
    check(!list(body.texts).length && !body.button)
    visitLayout(body.layout, (kind, source, node) => {
      component(kind, source, node, kind[0]!.toUpperCase() + kind.slice(1))
    })
    if (record(body.layout).kind === "wrap") {
      const files = new Map([[web ? "app/page.jsx" : "pages/home/index.wxml", result]])
      if (!web) files.set("pages/home/index.js", result.slice(1))
      return { sites: result, files, layout: false }
    }
  }
  for (const raw of list(body.texts)) {
    const node = record(raw)
    component("text", node.valueSpan, node, "Text")
  }
  if (body.button) {
    const button = record(body.button), nav = record(button.navigation), arg = record(nav.parameter)
    const target = record(web ? plan.destination : plan.pushTarget), page = record(target.page)
    const reference = record(record(web ? target.body : target.content).reference)
    component("text", button.valueSpan, button, "Button")
    const call = location(nav.span), declaration = location(page.declaration)
    const { event, options } = navigationEvent(artifact, button, call)
    result.push(event)
    // 目标声明可以原地不动，仍须核实本次路由路径。
    const path = location(page.pathSpan)
    check(bindings(path).some(b => b.kind === "clientPage" && b.page.route &&
      spanKey(b.page.declaration) === spanKey(declaration) && spanKey(b.page.route.pathSpan) === spanKey(path)))
    for (const [kind, span] of [["navigation", call], ["argument", location(arg.span)],
      ["value", location(arg.valueSpan)], ["parameter", location(record(page.parameter).span)]] as const) {
      check(bindings(span).some(b => b.kind === "clientNavigation" &&
        spanKey(b.navigation.span) === spanKey(call) && spanKey(b.navigation.target) === spanKey(declaration)))
      result.push({ kind, span })
    }
    const read = parameterRead(artifact, page, reference)
    check(read)
    result.push({ kind: "read", span: location(reference.expressionSpan), ...(!read.direct && { field: read.field }) })
    const expected: Expected = options ? navigationFiles(artifact, web, button, target, result)
      : { sites: result, layout: !!body.layout, files: undefined }
    if (web) return expected
    // 微信只核标出的方法和两个 JSON 字符串。普通导航跨文件的同文位置仍依赖受信映射。
    return { ...expected, verify(kind, index, fragment, path) {
      if (kind === "navigation") check(fragment === "wx.navigateTo")
      else if (kind === "argument") check(matchesLabel(fragment, text(arg.name)))
      else if (kind === "value") check(typeof arg.value === "string" && matchesLabel(fragment, arg.value))
      else expected.verify?.(kind, index, fragment, path)
    } }
  }
  check(result.length)
  return { sites: result, layout: !!body.layout, files: undefined }
}

/** 宿主传入已独立核验的映射摘要和本次完整生成文件。只定位生成源码，不证明打包或运行。 */
export function locateGenerated(graph: SourceGraph, basis: Basis,
  files: { plan: Uint8Array; sourceMap: Uint8Array; generated: ReadonlyMap<string, Uint8Array> },
  query: GeneratedQuery) {
  const change = sourceChanges.get(graph)
  const web = basis.target === "browser"
  const artifact = clientArtifact(graph, basis, web, files)
  const result = matchGenerated(basis, artifact.map, files.generated, sources(artifact, web), query)
  // 受信宿主读取文件时可能同步更正引用。即使随后恢复原值也不能交付旧定位。
  check(sourceChanges.get(graph) === change)
  return result
}

// 只匹配已核对来源的文件和区间。首显与普通生成物分别核准其来源。
export function matchGenerated(basis: Pick<Basis, "buildId" | "target">, map: Record<string, unknown>,
  generated: ReadonlyMap<string, Uint8Array>, expected: Expected, query: GeneratedQuery) {
  const [result] = matchGeneratedBatch(basis, map, generated, expected, [query])
  check(result)
  return result
}

// 同批共用一次文件与位置校验。文件不在映射内或偏移越界时不能报已查空。
export function matchGeneratedBatch(basis: Pick<Basis, "buildId" | "target">, map: Record<string, unknown>,
  generated: ReadonlyMap<string, Uint8Array>, expected: Expected, queries: readonly GeneratedQuery[]) {
  const web = basis.target === "browser"
  only(map, ["buildId", "target", "files"])
  check((web || basis.target === "wechat") && map.target === basis.target && map.buildId === basis.buildId)
  const { sites, layout, files: sequencesByPath } = expected
  if (expected.complete) check(sequencesByPath && generated.size === sequencesByPath.size + (web ? templates.size : 0))
  const known = new Map(sites.map(site => [site.kind + ":" + spanKey(site.span), site]))
  const texts = sites.filter(site => site.kind === "text")
  // 布局视图保留整个前序序列。微信另有一份按同一顺序写入的正文数据。
  const sequences = layout ? new Set(web ? [sites] : [sites, texts]) : undefined
  const seen = new Set<Site>(), paths = new Set<string>()
  const roots = queries.map(query => ({ query, source: "span" in query && spanKey(query.span),
    hits: [] as (Position & Site)[] }))
  for (const raw of list(map.files)) {
    const file = record(raw)
    only(file, ["path", "sha256", "sites"])
    const path = moduleFile("package.json", text(file.path))
    const bytes = generated.get(path)
    check(!paths.has(path) && bytes && hash(bytes) === file.sha256 && isUtf8(bytes))
    paths.add(path)
    const entries = list(file.sites)
    if (templates.has(path)) check(web && !entries.length)
    let required: FileSites | undefined
    if (sequencesByPath && (entries.length || sequencesByPath.has(path))) {
      required = sequencesByPath.get(path)
      check(required && (required instanceof Map || required.length === entries.length))
      sequencesByPath.delete(path)
    } else if (sequences && entries.length) {
      required = record(entries[0]).kind === "text" ? texts : sites
      check(sequences.delete(required) && entries.length === required.length)
    }
    let end = 0, index = 0
    for (const [position, entry] of entries.entries()) {
      const item = record(entry)
      only(item, ["kind", "span", "start", "end"])
      only(record(item.span), ["file", "start", "end"])
      const site = known.get(text(item.kind) + ":" + spanKey(location(item.span)))
      check(site && site.kind === item.kind)
      if (required instanceof Map) {
        const left = required.get(site)
        check(left)
        if (left === 1) required.delete(site)
        else required.set(site, left - 1)
      } else if (required) check(site === required[index++])
      else if (site.kind === "text") check(site === texts[index++])
      const start = count(item.start)
      check(end <= start)
      end = count(item.end)
      // 文件已核 UTF-8，两个边界都不能落在续字节上。
      check(start < end && end <= bytes.length &&
        (bytes[start]! & 0xc0) !== 0x80 && (end === bytes.length || (bytes[end]! & 0xc0) !== 0x80))
      expected.verify?.(site.kind, position, Buffer.from(bytes.subarray(start, end)).toString("utf8"), path)
      seen.add(site)
      for (const { query, source, hits } of roots) {
        if ("path" in query ? path === query.path && start <= query.offset && query.offset < end
          : spanKey(site.span) === source || site.readSpan && spanKey(site.readSpan) === source) {
          hits.push({ ...site, path, start, end })
        }
      }
    }
    if (required instanceof Map) check(!required.size)
    else check(required || !index || index === texts.length)
  }
  check(!sequencesByPath?.size && !sequences?.size && paths.size === generated.size && seen.size === sites.length)
  if (web) for (const path of templates) check(paths.has(path))
  return roots.map(({ query, hits }) => {
    if ("path" in query && (!paths.has(query.path) || count(query.offset) > generated.get(query.path)!.length)) return
    return hits
  })
}
