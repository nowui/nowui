import type { ClientFacts, ComponentSite, Declaration, ListSite, SourceSpan, TableSite } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

type Table = Omit<TableSite, "columns">
export type CollectionBinding =
  | { kind: "clientList"; list: ListSite }
  | { kind: "clientTable"; table: Table }
  | { kind: "clientTableColumn"; table: Table; column: TableSite["columns"][number] }

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("列表或表格与本端集合、原字段或本次使用位置不符")
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.end < outer.end
}

export function collectionSites(client: ClientFacts, selected: ReadonlySet<string>,
  resolve: (s: SourceSpan) => Declaration | undefined, uses: (id: string) => readonly SourceSpan[],
  uniqueReference: (span: SourceSpan, target: string) => boolean, link: (key: string, binding: CollectionBinding) => void) {
  const lists = client.components.filter(c => c.origin.kind === "sdk" && c.name === "List")
  const tables = client.components.filter(c => c.origin.kind === "sdk" && c.name === "Table")
  check(lists.length ? client.lists?.length === lists.length : client.lists === undefined)
  check(tables.length ? client.target === "web" && client.tables?.length === tables.length : client.tables === undefined)
  if (!lists.length && !tables.length) return
  const stateBindings = new Map(client.states?.flatMap(s => s.bindings.map((binding, index) =>
    [spanKey(binding), index] as const)))
  function copy({ file, start, end }: SourceSpan) {
    check(selected.has(file))
    return Object.freeze({ file, start, end })
  }
  function add(binding: CollectionBinding, positions: SourceSpan[]) {
    for (const key of new Set(positions.map(spanKey))) link(key, binding)
  }
  function collection(component: ComponentSite, raw: ListSite | TableSite) {
    const { span, itemsSpan, keySpan, rowKey, sourceSpan } = raw
    check(spanKey(component.span) === spanKey(span) && typeof rowKey === "string" && rowKey.length &&
      component.attributes.every(a => a.kind === "property"))
    const positions = [span, component.tagSpan, sourceSpan]
    function attribute(name: string, value: SourceSpan) {
      const attr = component.attributes.find(a => a.kind === "property" && a.name === name)
      check(attr?.kind === "property" && spanKey(attr.valueSpan) === spanKey(value))
      positions.push(attr.span, attr.nameSpan, value)
    }
    attribute("items", itemsSpan)
    attribute("rowKey", keySpan)
    if ("columnsSpan" in raw) attribute("columns", raw.columnsSpan)
    const inline = spanKey(sourceSpan) === spanKey(itemsSpan)
    const source = resolve(sourceSpan)
    check((inline || source) && raw.declarations.length)
    const bindingIndex = stateBindings.get(spanKey(sourceSpan))
    const table = component.name === "Table"
    if (raw.aliases !== undefined) check(bindingIndex === 0 && raw.aliases.length)
    const aliases = []
    if (bindingIndex !== undefined || (table && !inline)) {
      // 同修订可单独更正引用。只沿编译器已核实的常量赋值，缺一跳就撤下本集合。
      let input = itemsSpan
      for (const { declaration, initializer } of raw.aliases ?? []) {
        const alias = resolve(declaration)
        if (!alias || stateBindings.has(spanKey(declaration)) ||
            !ordered(declaration, initializer) || !uniqueReference(input, alias.id)) return
        positions.push(declaration, initializer)
        aliases.push(Object.freeze({ declaration: copy(declaration), initializer: copy(initializer) }))
        input = initializer
      }
      if (!source || (bindingIndex !== undefined && bindingIndex !== 0) || !uniqueReference(input, source.id)) return
    }

    // 显式类型取字段声明，推导数组取原项顺序。字符串属性名可能没有普通标识符声明。
    const unnamed = table ? new Map<string, string>() : undefined
    function fields(name: string, sites: readonly SourceSpan[]) {
      check(sites.length === raw.declarations.length)
      return Object.freeze(sites.map((site, i) => {
        const prior = sites[i - 1]
        const field = resolve(site)
        if (field) check(field.name === name)
        else if (unnamed) {
          const key = spanKey(site)
          check(!unnamed.has(key) || unnamed.get(key) === name)
          unnamed.set(key, name)
        }
        check(!prior || prior.file === site.file && prior.end < site.start)
        if (inline) check(inside(sourceSpan, site))
        return copy(site)
      }))
    }
    const declarations = fields(rowKey, raw.declarations)
    const common = { span: copy(span), itemsSpan: copy(itemsSpan), sourceSpan: copy(sourceSpan),
      ...(aliases.length && { aliases: Object.freeze(aliases) }), rowKey, keySpan: copy(keySpan), declarations }
    return { common, positions, fields }
  }

  for (const [index, raw] of (client.lists ?? []).entries()) {
    const component = lists[index]!
    const site = collection(component, raw)
    if (!site) continue
    const { span, callbackSpan, rowSpan } = raw
    const row = resolve(rowSpan)
    check(row && rowSpan.file === span.file && callbackSpan.file === span.file &&
      callbackSpan.start <= rowSpan.start && rowSpan.end < callbackSpan.end &&
      component.children.some(c => c.kind === "expression" && inside(c.span, callbackSpan)))
    for (const ref of uses(row.id)) {
      check(ref.file === span.file && rowSpan.end <= ref.start && ref.end <= callbackSpan.end)
      site.positions.push(ref)
    }
    const list = Object.freeze({ ...site.common, callbackSpan: copy(callbackSpan), rowSpan: copy(rowSpan) })
    add({ kind: "clientList", list }, [...site.positions, callbackSpan, rowSpan, ...list.declarations])
  }

  for (const [index, raw] of (client.tables ?? []).entries()) {
    const site = collection(tables[index]!, raw)
    if (!site) continue
    const { columnsSpan, columns } = raw
    const table = Object.freeze({ ...site.common, columnsSpan: copy(columnsSpan) })
    add({ kind: "clientTable", table }, [...site.positions, ...table.declarations])
    check(columns.length)
    // 字段按本列原声明顺序与行键对应。标题只是位置，不能作为列身份。
    const names = new Set<string>()
    for (const [i, item] of columns.entries()) {
      const { span, colKey, colKeySpan, titleSpan } = item
      check(typeof colKey === "string" && colKey && colKey !== "__proto__" && !names.has(colKey))
      names.add(colKey)
      check(inside(columnsSpan, span) && (!i || ordered(columns[i - 1]!.span, span)) &&
        inside(span, colKeySpan) && inside(span, titleSpan) &&
        (ordered(colKeySpan, titleSpan) || ordered(titleSpan, colKeySpan)))
      const declarations = site.fields(colKey, item.declarations)
      if (colKey === table.rowKey) check(declarations.every((s, j) => spanKey(s) === spanKey(table.declarations[j]!)))
      const column = Object.freeze({ span: copy(span), colKey, colKeySpan: copy(colKeySpan),
        titleSpan: copy(titleSpan), declarations })
      add({ kind: "clientTableColumn", table, column }, [table.span, columnsSpan, span, colKeySpan, titleSpan, ...declarations])
    }
  }
}
