import type { ClientFacts, ComponentSite, Declaration, FormSite, SourceSpan } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

type Form = Omit<FormSite, "fields">
export type FormBinding =
  | { kind: "clientForm"; form: Form }
  | { kind: "clientFormField"; form: Form; field: FormSite["fields"][number] }

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("表单与本层草稿、初值字段或直接编辑器不符")
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.end < outer.end
}

function attribute(site: ComponentSite, name: string, span: SourceSpan) {
  check(site.attributes.every(a => a.kind === "property"))
  const attr = site.attributes.find(a => a.kind === "property" && a.name === name)
  check(attr?.kind === "property" && spanKey(attr.valueSpan) === spanKey(span))
  return attr
}

type ComponentAt = (span: SourceSpan) => ComponentSite | undefined

// type 的含义由编译器核准。只沿本次仍有效的组件、直接子项和最终属性回到表单。
function submitterSite(raw: FormSite, component: ComponentAt, owns: (item: SourceSpan) => boolean,
  positions: SourceSpan[]) {
  if (!raw.submitter) return
  const { columnSpan, buttonSpan, typeSpan } = raw.submitter
  const column = component(columnSpan), button = component(buttonSpan)
  if (column?.name !== "Column" || button?.name !== "Button" || columnSpan.file !== raw.callbackSpan.file ||
    !ordered(raw.draftSpan, columnSpan) || columnSpan.end > raw.callbackSpan.end ||
    !column.children.some(c => c.kind === "element" && spanKey(c.span) === spanKey(buttonSpan)) ||
    !column.children.some(c => c.kind === "element" && owns(c.span))) return
  let type
  for (const attr of button.attributes) {
    for (const prop of attr.kind === "property" ? [attr] : attr.properties ?? []) {
      if (prop.overriddenBy) continue
      if (prop.name === "onClick") return
      if (prop.name === "type") type = prop
    }
  }
  if (!type || type.uncertain || type.value !== "dynamic" || spanKey(type.valueSpan) !== spanKey(typeSpan)) return
  positions.push(column.span, column.tagSpan, button.span, button.tagSpan, type.span, type.nameSpan, type.valueSpan)
  for (const child of button.children) if (child.kind === "text") positions.push(child.span)
  return Object.freeze({ columnSpan: column.span, buttonSpan: button.span, typeSpan: type.valueSpan })
}

// 从同版 SDK 使用点确认所属层级，再核对草稿和字段两条引用。源码实例不代表实际挂载。
export function formSites(client: ClientFacts, resolve: (s: SourceSpan) => Declaration | undefined,
  uses: (id: string) => readonly SourceSpan[], uniqueReference: (span: SourceSpan, target: string) => boolean,
  component: ComponentAt, link: (key: string, binding: FormBinding) => void) {
  const forms: ComponentSite[] = []
  const controls = new Map<string, ComponentSite>()
  const owners = new Map<string, ComponentSite>()
  const stack: ComponentSite[] = []
  for (const site of client.components) {
    if (site.origin.kind !== "sdk") continue
    if (site.name === "Form" || site.name === "FormItem") {
      while (stack.length && !inside(stack.at(-1)!.span, site.span)) stack.pop()
      if (site.name === "Form") {
        forms.push(site)
        stack.push(site)
      } else {
        check(stack.length)
        owners.set(spanKey(site.span), stack.at(-1)!)
      }
    }
    if (["FormItem", "Input", "Switch"].includes(site.name)) controls.set(spanKey(site.span), site)
  }
  if (!forms.length) return check(client.forms === undefined)
  check(client.forms && client.forms.length === forms.length)
  function copy({ file, start, end }: SourceSpan) {
    return Object.freeze({ file, start, end })
  }
  function add(binding: FormBinding, positions: SourceSpan[]) {
    for (const key of new Set(positions.map(spanKey))) link(key, binding)
  }
  for (const [index, raw] of client.forms.entries()) {
    const site = forms[index]!
    const { span, callbackSpan, draftSpan, initialSpan, submitSpan } = raw
    check(spanKey(site.span) === spanKey(span) && callbackSpan.file === draftSpan.file &&
      callbackSpan.start <= draftSpan.start && draftSpan.end < callbackSpan.end)
    check(site.children.some(x => x.kind === "expression" && inside(x.span, callbackSpan)))
    const init = attribute(site, "initialValues", initialSpan)
    const submit = attribute(site, "onSubmit", submitSpan)
    const draft = resolve(draftSpan)
    check(draft && raw.fields.length)
    const refs = new Map(uses(draft.id).filter(s => s.file === span.file).map(s => [s.start, s]))
    const roots = [span, site.tagSpan, initialSpan, draftSpan, callbackSpan, submitSpan]
    const locations = [...roots, init.span, init.nameSpan, submit.span, submit.nameSpan]
    const submitter = submitterSite(raw, component, item => owners.get(spanKey(item)) === site, locations)
    const form = Object.freeze({ span: copy(span), callbackSpan: copy(callbackSpan), draftSpan: copy(draftSpan),
      initialSpan: copy(initialSpan), submitSpan: copy(submitSpan), ...(submitter && { submitter }) })
    add({ kind: "clientForm", form }, locations)
    let previous = initialSpan.start
    const names = new Set<string>()
    for (const { name, kind, nameSpan, valueSpan, binding } of raw.fields) {
      const column = resolve(nameSpan)
      check(column && column.name === name && name !== "__proto__" && !names.has(name) && (kind === "text" || kind === "boolean") &&
        inside(initialSpan, nameSpan) && inside(initialSpan, valueSpan) && ordered(nameSpan, valueSpan) &&
        previous < nameSpan.start)
      previous = valueSpan.end
      names.add(name)
      const field = { name, kind, nameSpan: copy(nameSpan), valueSpan: copy(valueSpan) }
      const positions = [...roots, nameSpan, valueSpan]
      if (binding === undefined) {
        add({ kind: "clientFormField", form, field: Object.freeze(field) }, positions)
        continue
      }
      const { itemSpan, editorSpan, editor, fieldSpan } = binding
      const item = controls.get(spanKey(itemSpan))
      const control = controls.get(spanKey(editorSpan))
      check(item && owners.get(spanKey(itemSpan)) === site &&
        callbackSpan.file === itemSpan.file && callbackSpan.start < itemSpan.start && itemSpan.end <= callbackSpan.end &&
        control && control.name === editor && editor === (kind === "text" ? "Input" : "Switch"))
      // 已绑定的主编辑器不能再独立接收受控值或变更处理器。
      for (const attr of control.attributes) {
        check(attr.kind === "property" || !attr.dynamic)
        for (const prop of attr.kind === "property" ? [attr] : attr.properties ?? []) {
          check(prop.name === "disabled" || editor === "Input" && prop.name === "readOnly")
        }
      }
      const children = item.children.filter(c => c.kind === "element")
      check(children.length === 1 && spanKey(children[0]!.span) === spanKey(editorSpan))
      const prop = attribute(item, "field", fieldSpan)
      const receiver = refs.get(fieldSpan.start)
      const member = uses(column.id).find(r => r.file === span.file && r.end === fieldSpan.end)
      check(receiver && member && ordered(receiver, member))
      owners.delete(spanKey(itemSpan))
      controls.delete(spanKey(editorSpan))
      // 同一位置还指向别处时，保留原声明和其他字段，不交付有歧义的编辑器关联。
      if (!uniqueReference(receiver, draft.id) || !uniqueReference(member, column.id)) continue
      const bound = Object.freeze({ itemSpan: copy(itemSpan), fieldSpan: copy(fieldSpan), editor, editorSpan: copy(editorSpan) })
      positions.push(itemSpan, item.tagSpan, fieldSpan, prop.span, prop.nameSpan, receiver, member, editorSpan, control.tagSpan)
      add({ kind: "clientFormField", form, field: Object.freeze({ ...field, binding: bound }) }, positions)
    }
  }
  check(!owners.size)
}
