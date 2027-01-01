import type { ClientFacts, ComponentSite, Declaration, IndexListSite, ListSite, SourceSpan, TableSite, TreeSite } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { ordered, spanKey } from "./locations.js"

type Table = Omit<TableSite, "columns">
type TreeNode = TreeSite["nodes"][number]
type IndexSection = IndexListSite["sections"][number]
export type CollectionBinding =
  | { kind: "clientList"; list: ListSite }
  | { kind: "clientIndexSection"; indexSpan: SourceSpan; section: IndexSection }
  | { kind: "clientTree"; tree: Omit<TreeSite, "nodes"> }
  | { kind: "clientTreeNode"; treeSpan: SourceSpan; node: TreeNode }
  | { kind: "clientTable"; table: Table }
  | { kind: "clientTableColumn"; table: Table; column: TableSite["columns"][number] }

// 树和空索引段的读取可能绑定到显式类型。只保留当前修订内的原引用，不按首项猜声明。
export const collectionReferences = new WeakMap<SourceGraph, ReadonlyMap<string, string | null>>()

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("列表、树或表格与本端集合、原字段或本次使用位置不符")
}

function property(site: ComponentSite, name: string, value: SourceSpan) {
  const attr = site.attributes.find(a => a.kind === "property" && a.name === name)
  check(attr?.kind === "property" && !attr.overriddenBy && !attr.uncertain && spanKey(attr.valueSpan) === spanKey(value))
  return attr
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.end < outer.end
}

export function collectionSites(client: ClientFacts, selected: ReadonlySet<string>,
  resolve: (s: SourceSpan) => Declaration | undefined, uses: (id: string) => readonly SourceSpan[],
  uniqueReference: (span: SourceSpan, target: string) => boolean, link: (key: string, binding: CollectionBinding) => void) {
  const lists: ComponentSite[] = [], trees: ComponentSite[] = [], tables: ComponentSite[] = []
  const indexes: ComponentSite[] = []
  const sections = new Map<string, ComponentSite>()
  for (const site of client.components) {
    if (site.origin.kind !== "sdk") continue
    if (site.name === "List") lists.push(site)
    if (site.name === "Tree") trees.push(site)
    if (site.name === "Table") tables.push(site)
    if (site.name === "IndexList") indexes.push(site)
    if (site.name === "IndexSection") sections.set(spanKey(site.span), site)
  }
  check(lists.length ? client.lists?.length === lists.length : client.lists === undefined)
  check(indexes.length ? client.target === "app" && lists.length && client.indexLists?.length === indexes.length
    : client.indexLists === undefined && !sections.size)
  check(trees.length ? client.target === "web" && client.trees?.length === trees.length : client.trees === undefined)
  check(tables.length ? client.target === "web" && client.tables?.length === tables.length : client.tables === undefined)
  if (!lists.length && !tables.length && !trees.length) return
  const stateBindings = new Map(client.states?.flatMap(s => s.bindings.map((binding, index) =>
    [spanKey(binding), index] as const)))
  function copy({ file, start, end }: SourceSpan) {
    check(selected.has(file))
    return Object.freeze({ file, start, end })
  }
  function add(binding: CollectionBinding, positions: SourceSpan[]) {
    for (const key of new Set(positions.map(spanKey))) link(key, binding)
  }
  function collection(component: ComponentSite, raw: ListSite | TableSite | TreeSite) {
    const { span, itemsSpan, keySpan, rowKey, sourceSpan } = raw
    check(spanKey(component.span) === spanKey(span) && typeof rowKey === "string" && rowKey.length &&
      component.attributes.every(a => a.kind === "property"))
    const positions = [span, component.tagSpan, sourceSpan]
    function attribute(name: string, value: SourceSpan) {
      const attr = property(component, name, value)
      positions.push(attr.span, attr.nameSpan, value)
    }
    attribute("items", itemsSpan)
    attribute("rowKey", keySpan)
    if ("childrenKeySpan" in raw) attribute("childrenKey", raw.childrenKeySpan)
    if ("columnsSpan" in raw) attribute("columns", raw.columnsSpan)
    const inline = spanKey(sourceSpan) === spanKey(itemsSpan)
    const source = resolve(sourceSpan)
    check((inline || source) && raw.declarations.length)
    const bindingIndex = stateBindings.get(spanKey(sourceSpan))
    const table = component.name === "Table"
    if (raw.aliases !== undefined) check(!inline && raw.aliases.length)
    const aliases = []
    if (!inline) {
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

  function rowSites(component: ComponentSite, raw: ListSite) {
    const site = collection(component, raw)
    if (!site) return
    const { span, callbackSpan, rowSpan } = raw
    const row = resolve(rowSpan)
    check(row && rowSpan.file === span.file && callbackSpan.file === span.file &&
      callbackSpan.start <= rowSpan.start && rowSpan.end < callbackSpan.end &&
      component.children.some(c => c.kind === "expression" && inside(c.span, callbackSpan)))
    for (const ref of uses(row.id)) {
      check(ref.file === span.file && rowSpan.end <= ref.start && ref.end <= callbackSpan.end)
      if (uniqueReference(ref, row.id)) site.positions.push(ref)
    }
    return {
      common: { ...site.common, callbackSpan: copy(callbackSpan), rowSpan: copy(rowSpan) },
      positions: [...site.positions, callbackSpan, rowSpan, ...site.common.declarations],
    }
  }

  const linkedLists = new Map<string, boolean>()
  for (const [index, raw] of (client.lists ?? []).entries()) {
    const site = rowSites(lists[index]!, raw)
    if (indexes.length) linkedLists.set(spanKey(raw.span), !!site)
    if (site) add({ kind: "clientList", list: Object.freeze(site.common) }, site.positions)
  }

  // 同名标题、相同行键可以属于不同列表。只沿直属组件连接，集合改绑只撤下对应段。
  for (const [i, raw] of (client.indexLists ?? []).entries()) {
    const owner = indexes[i]!
    const children = owner.children.filter(c => c.kind === "element")
    check(spanKey(owner.span) === spanKey(raw.span) && children.length && children.length === raw.sections.length)
    const indexSpan = copy(raw.span)
    for (const [j, { span, valueSpan, labelSpan, listSpan }] of raw.sections.entries()) {
      const key = spanKey(span), list = spanKey(listSpan)
      const component = sections.get(key)
      check(component && key === spanKey(children[j]!.span))
      const items = component.children.filter(c => c.kind === "element")
      const linked = linkedLists.get(list)
      check(items.length === 1 && spanKey(items[0]!.span) === list && linked !== undefined)
      linkedLists.delete(list)
      check(component.attributes.every(a => a.kind === "property"))
      property(component, "value", valueSpan)
      property(component, "label", labelSpan)
      sections.delete(key)
      if (!linked) continue
      const section = Object.freeze({ span: copy(span), valueSpan: copy(valueSpan), labelSpan: copy(labelSpan),
        listSpan: copy(listSpan) })
      add({ kind: "clientIndexSection", indexSpan, section }, [indexSpan, span, valueSpan, labelSpan, listSpan])
    }
  }
  check(!sections.size)

  for (const [index, raw] of (client.trees ?? []).entries()) {
    const site = rowSites(trees[index]!, raw)
    if (!site) continue
    const { childrenKey, childrenKeySpan, arraySpan, rowKey, sourceSpan, declarations } = raw
    check(typeof childrenKey === "string" && childrenKey && childrenKey !== rowKey &&
      childrenKey !== "__proto__" && rowKey !== "__proto__" && !stateBindings.has(spanKey(sourceSpan)))
    check(spanKey(sourceSpan) === spanKey(raw.itemsSpan)
      ? spanKey(sourceSpan) === spanKey(arraySpan) : ordered(sourceSpan, arraySpan))
    const tree = Object.freeze({ ...site.common, childrenKey, childrenKeySpan: copy(childrenKeySpan), arraySpan: copy(arraySpan) })
    add({ kind: "clientTree", tree }, [...site.positions, arraySpan])

    // 只沿前序中仍包住本项的子数组回溯。每个节点只记直接父键，不复制整条路径。
    const stack: TreeNode[] = []
    // 显式类型只有一处外部声明。推导数组按根节点逐个对齐，不把子项混进根声明。
    const typed = declarations.length === 1 && !inside(arraySpan, declarations[0]!)
    let roots = 0
    for (const item of raw.nodes) {
      const { span, keyFieldSpan, keySpan, childrenFieldSpan, childrenSpan, parentKeySpan } = item
      check(inside(arraySpan, span) && inside(span, keyFieldSpan) && inside(span, keySpan) &&
        inside(span, childrenFieldSpan) && inside(span, childrenSpan) &&
        (ordered(keyFieldSpan, keySpan, childrenFieldSpan, childrenSpan) ||
          ordered(childrenFieldSpan, childrenSpan, keyFieldSpan, keySpan)))
      const key = resolve(keyFieldSpan), children = resolve(childrenFieldSpan)
      check((!key || key.name === rowKey) && (!children || children.name === childrenKey))
      while (stack.length && ordered(stack.at(-1)!.span, span)) stack.pop()
      const parent = stack.at(-1)
      if (parent) {
        check(inside(parent.childrenSpan, span) && parentKeySpan && spanKey(parentKeySpan) === spanKey(parent.keySpan))
      } else {
        check(parentKeySpan === undefined)
        if (!typed) check(roots < declarations.length && spanKey(declarations[roots]!) === spanKey(keyFieldSpan))
        roots++
      }
      const node = Object.freeze({ span: copy(span), keyFieldSpan: copy(keyFieldSpan), keySpan: copy(keySpan),
        childrenFieldSpan: copy(childrenFieldSpan), childrenSpan: copy(childrenSpan),
        ...(parent && { parentKeySpan: parent.keySpan }) })
      add({ kind: "clientTreeNode", treeSpan: tree.span, node }, [tree.span, span, keyFieldSpan, keySpan,
        childrenFieldSpan, childrenSpan, parent?.childrenSpan ?? arraySpan])
      stack.push(node)
    }
    check(typed || roots === declarations.length)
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
