import type { ComponentProperty, ComponentSite, SourceSpan } from "@nowui/compiler"
import { count, flag, text } from "./evidence.js"
import { spanKey } from "./locations.js"

type Key = NonNullable<ComponentSite["key"]>
type Origin = ComponentSite["origin"]
export type ComponentBinding =
  | { kind: "clientComponent"; component: ComponentSite }
  | { kind: "clientComponentUse"; name: string; span: SourceSpan; tagSpan: SourceSpan }

function check(value: unknown): asserts value {
  if (!value) throw new Error("组件来源、实例键或属性覆盖位置与本次客户端事实不符")
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start <= inner.start && inner.end <= outer.end
}

// 只留本组件的直接子项位置。重复使用同一对象时，每次展开有各自的后续覆盖。
export function componentSite(raw: ComponentSite, origin: Origin, selected: ReadonlySet<string>,
  currentSpread: (span: SourceSpan) => boolean) {
  const locations = new Set<string>()
  function at({ file, start, end }: SourceSpan, outer?: SourceSpan) {
    const span = Object.freeze({ file, start, end })
    check(selected.has(file) && (!outer || inside(outer, span)))
    locations.add(spanKey(span))
    return span
  }
  const span = at(raw.span)
  const tagSpan = at(raw.tagSpan, span)
  check(tagSpan.start > span.start && tagSpan.end < span.end)
  const last = new Map<string, ComponentProperty>()
  function site(item: ComponentProperty | Key) {
    const span = at(item.span)
    check(item.uncertain === undefined || item.uncertain === true && !item.overriddenBy)
    return { span, nameSpan: at(item.nameSpan, span), valueSpan: at(item.valueSpan, span),
      ...(item.uncertain && { uncertain: true as const }),
      ...(item.overriddenBy && { overriddenBy: at(item.overriddenBy) }) }
  }
  function property(item: ComponentProperty): ComponentProperty {
    const { value, name } = item
    check(item.kind === "property" && text(name) !== "key" && (typeof value === "boolean" || value === "dynamic"))
    const prior = last.get(name)
    if (prior) check(prior.overriddenBy && spanKey(prior.overriddenBy) === spanKey(item.nameSpan))
    const result = Object.freeze({ kind: "property" as const, name, value, ...site(item) })
    last.set(name, result)
    return result
  }
  let end = tagSpan.end
  function next(child: SourceSpan) {
    check(inside(span, child) && end <= child.start)
    end = child.end
  }
  // 无法定位属性全集的展开可能改写前值。带有部分属性时以编译器标记为准。
  let opaque = -1
  let current = true
  const attributes = Object.freeze(raw.attributes.map((attr, index) => {
    next(attr.span)
    if (attr.kind === "property") return property(attr)
    check(attr.kind === "spread" && (attr.dynamic || attr.properties))
    // 仅含 key 的展开也有空属性表。目标变更后，原属性、覆盖顺序和实例键不能拆开复用。
    if (attr.properties && !currentSpread(attr.valueSpan)) current = false
    if (!attr.properties) opaque = index
    else for (let i = 1; i < attr.properties.length; i++) {
      const a = attr.properties[i - 1]!.span, b = attr.properties[i]!.span
      check(a.file === b.file && a.end <= b.start)
    }
    const span = at(attr.span)
    return Object.freeze({ kind: "spread" as const, span, valueSpan: at(attr.valueSpan, span),
      dynamic: flag(attr.dynamic), ...(attr.properties && { properties: Object.freeze(attr.properties.map(property)) }) })
  }))
  if (!current) return
  for (const item of last.values()) check(!item.overriddenBy)
  for (let i = 0; i < opaque; i++) {
    const attr = attributes[i]!
    for (const item of attr.kind === "property" ? [attr] : attr.properties ?? []) {
      check(item.overriddenBy || item.uncertain)
    }
  }
  // key 下标计入直接 key，但展开中的 key 与该展开共享一个下标。
  const keys = raw.key ? [...(raw.key.previous ?? []), raw.key] : []
  let direct = 0
  const parts = keys.map((item, i) => {
    const index = count(item.index)
    const prior = keys[i - 1]
    if (prior) check(prior.index <= index && prior.overriddenBy && spanKey(prior.overriddenBy) === spanKey(item.nameSpan))
    const offset = index - direct
    const attr = attributes[offset]
    check(offset >= 0 && offset <= attributes.length)
    if (inside(span, item.span) && !(attr && inside(attr.span, item.span))) {
      check((attributes[offset - 1]?.span.end ?? tagSpan.end) <= item.span.start &&
        item.span.end <= (attr?.span.start ?? raw.children[0]?.span.start ?? span.end))
      direct++
    } else check(attr?.kind === "spread" && attr.properties)
    if (index - direct < opaque) check(item.overriddenBy || item.uncertain)
    return Object.freeze({ index, ...site(item) })
  })
  const key = parts.pop()
  check(!key?.overriddenBy)
  const children = Object.freeze(raw.children.map(child => {
    next(child.span)
    check(["text", "expression", "element", "fragment"].includes(child.kind))
    return Object.freeze({ kind: child.kind, span: at(child.span) })
  }))
  const component = Object.freeze({ name: text(raw.name), span, tagSpan, origin, attributes, children,
    ...(key && { key: Object.freeze({ ...key, ...(parts.length && { previous: Object.freeze(parts) }) }) }) })
  return { component, locations, hasValue: last.has("value") }
}
