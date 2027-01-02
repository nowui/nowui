import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { checkLiteralLabel } from "./components.js"
import type { SourceSpan, StateSite } from "./facts.js"
import { unwrap } from "./literals.js"
import { fields, fixedSource } from "./lower-list.js"
import { imported } from "./lower-navigation.js"
import { directInput, stateBindings } from "./lower-state.js"

export async function lowerChoice(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, sdk: string, name: "RadioGroup" | "CheckboxGroup") {
  // 选项常量可在状态的任一侧。两处声明都须由实际引用选中，不能略过多余语句。
  const ownsState = (s: ts.Statement) => s.getStart() <= state.span.start && state.span.end <= s.end
  const { value, setter, initial, id, call } = stateBindings(root, prefix.filter(ownsState), state)
  check(initial && !call.questionDotToken, call, "请直接初始化选择组状态")
  const { input, fields: props, disabled, options } = await directInput(project, root, name, value, setter)
  check(options, input, "请直接提供本组选项")
  const source = unwrap(options)
  const { expression, binding } = await fixedSource(project, source, prefix.filter(s => !ownsState(s)))
  const array = unwrap(expression)
  check(ts.isArrayLiteralExpression(array), array, "请选择完整的本地固定选项数组")
  // 页、Page 和选择组各占一项。组名、候选和初值均按计划保存的原值计量。
  check(array.elements.length <= 509, array.elements[509] ?? array, "选择组超过 509 项")
  let bytes = Buffer.byteLength(props.label)
  check(bytes <= 49_152, input, "选择组名称超过 49152 个 UTF-8 字节")
  function text(node: ts.StringLiteral) {
    bytes += Buffer.byteLength(node.text)
    check(bytes <= 49_152, node, "选择组名称、选项和初值合计超过 49152 个 UTF-8 字节")
    return node.text
  }
  const keys = new Set<string>()
  const items = array.elements.map(item => {
    const pair = fields(item)
    const key = pair.find(f => f.name.text === "key")?.value
    const label = pair.find(f => f.name.text === "label")?.value
    check(pair.length === 2 && key && label, item, "选项须直接声明 key 和 label")
    checkLiteralLabel(label, "选项名称须为有效的非空白文字")
    check(key.text.length && !keys.has(key.text), key, "选项键须非空且不能重复")
    keys.add(key.text)
    return { span: location(item), key: text(key), keySpan: location(key), label: text(label), labelSpan: location(label) }
  })

  const single = name === "RadioGroup"
  const values = single ? [initial] : ts.isArrayLiteralExpression(initial) && initial.elements
  check(values, initial, "多选初值须直接声明完整的键数组")
  const selected = new Map<string, SourceSpan>()
  const picks = values.map(node => {
    check(ts.isStringLiteral(node) && keys.has(node.text), node, "初值须为本组选项中的字符串键")
    const span = location(node)
    const prior = selected.get(node.text)
    if (prior) throw new ApiError(span, "多选初始键重复", "每个键只选择一次。", [
      new ApiError(prior, "首次选中于此").diagnostic,
    ])
    selected.set(node.text, span)
    return { key: text(node), span }
  })
  return { input, init: {
    span: state.span, importSpan: await imported(project, id, sdk),
    bindingSpan: state.bindings[0]!, setterSpan: state.bindings[1]!, initialSpan: state.initialSpan, initial: picks,
  }, fields: {
    kind: single ? "radio" : "checkbox", ...props, ...(disabled && { disabled }),
    optionsSpan: location(source), ...(binding && { optionsBindingSpan: location(binding) }),
    arraySpan: location(array), options: items,
  } }
}
