import type { ClientFacts, Declaration, ListSite, SourceSpan } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

export type ListBinding = { kind: "clientList"; list: ListSite }

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("列表与本端集合、行键声明或本次行参数不符")
}

// 行键可来自显式行类型，也可来自逐项推导的属性。只使用编译器保留的位置，不用首项代替其余项。
export function listSites(client: ClientFacts, selected: ReadonlySet<string>,
  resolve: (s: SourceSpan) => Declaration | undefined, uses: (id: string) => readonly SourceSpan[],
  uniqueReference: (span: SourceSpan, target: string) => boolean, link: (key: string, binding: ListBinding) => void) {
  const components = client.components.filter(c => c.origin.kind === "sdk" && c.name === "List")
  if (!components.length) return check(client.lists === undefined)
  check(client.lists && components.length === client.lists.length)
  function copy({ file, start, end }: SourceSpan) {
    check(selected.has(file))
    return Object.freeze({ file, start, end })
  }
  const stateBindings = new Map(client.states?.flatMap(s => s.bindings.map((binding, index) =>
    [spanKey(binding), index] as const)))
  lists: for (const [index, raw] of client.lists.entries()) {
    const component = components[index]!
    const { span, itemsSpan, keySpan, rowKey, sourceSpan, callbackSpan, rowSpan } = raw
    check(spanKey(component.span) === spanKey(span) && typeof rowKey === "string" && rowKey.length &&
      component.attributes.every(a => a.kind === "property"))
    const positions = [span, component.tagSpan, itemsSpan, keySpan, sourceSpan, callbackSpan, rowSpan]
    for (const [name, value] of [["items", itemsSpan], ["rowKey", keySpan]] as const) {
      const attr = component.attributes.find(a => a.kind === "property" && a.name === name)
      check(attr?.kind === "property" && spanKey(attr.valueSpan) === spanKey(value))
      positions.push(attr.span, attr.nameSpan)
    }
    const row = resolve(rowSpan)
    check(row && rowSpan.file === span.file && callbackSpan.file === span.file &&
      callbackSpan.start <= rowSpan.start && rowSpan.end < callbackSpan.end &&
      component.children.some(c => c.kind === "expression" &&
        c.span.start < callbackSpan.start && callbackSpan.end < c.span.end))
    // 常量子项可以不读取当前行。只关联该形参的已解析引用，不收同名闭包或其他集合的读取。
    for (const ref of uses(row.id)) {
      check(ref.file === span.file && rowSpan.end <= ref.start && ref.end <= callbackSpan.end)
      positions.push(ref)
    }
    const inline = spanKey(sourceSpan) === spanKey(itemsSpan)
    const source = resolve(sourceSpan)
    check((inline || source) && raw.declarations.length)
    const bindingIndex = stateBindings.get(spanKey(sourceSpan))
    if (raw.aliases !== undefined) check(bindingIndex === 0 && raw.aliases.length)
    const aliases = []
    if (bindingIndex !== undefined) {
      // 同修订可单独更正引用。只沿编译器已核实的常量赋值，缺一跳就撤下本列表。
      let input = itemsSpan
      for (const { declaration, initializer } of raw.aliases ?? []) {
        const alias = resolve(declaration)
        if (!alias || stateBindings.has(spanKey(declaration)) ||
            !ordered(declaration, initializer) || !uniqueReference(input, alias.id)) continue lists
        positions.push(declaration, initializer)
        aliases.push(Object.freeze({ declaration: copy(declaration), initializer: copy(initializer) }))
        input = initializer
      }
      if (!source || bindingIndex !== 0 || !uniqueReference(input, source.id)) continue
    }
    const declarations = Object.freeze(raw.declarations.map((site, i) => {
      const prior = raw.declarations[i - 1]
      const field = resolve(site)
      // 字符串属性名可能没有普通标识符声明，保留已选原位置，不伪造符号。
      check(!field || field.name === rowKey)
      check(!prior || prior.file === site.file && prior.end < site.start)
      if (inline) check(site.file === sourceSpan.file && site.start > sourceSpan.start && site.end < sourceSpan.end)
      positions.push(site)
      return copy(site)
    }))
    const list = Object.freeze({ span: copy(span), itemsSpan: copy(itemsSpan), sourceSpan: copy(sourceSpan),
      ...(aliases.length && { aliases: Object.freeze(aliases) }), rowKey, keySpan: copy(keySpan), declarations,
      callbackSpan: copy(callbackSpan), rowSpan: copy(rowSpan) })
    const binding = Object.freeze({ kind: "clientList" as const, list })
    for (const key of new Set(positions.map(spanKey))) link(key, binding)
  }
}
