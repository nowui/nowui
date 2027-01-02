import type { ClientFacts, Declaration, NavigationSite, PageSite, SourceSpan } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

type Route = NonNullable<PageSite["route"]>

export type PageBinding =
  | { kind: "clientPage"; page: PageSite }
  | { kind: "clientNavigation"; navigation: NavigationSite }
  | { kind: "clientFinish"; finish: NonNullable<ClientFacts["finishes"]>[number] }

function check(value: unknown): asserts value {
  if (!value) throw new Error("页面、生命周期或导航参数与本端实际声明不符")
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.end < outer.end
}

export function pageSites(client: ClientFacts, selected: ReadonlySet<string>,
  resolve: (span: SourceSpan) => Declaration | undefined, refersToPage: (page: Declaration, span: SourceSpan) => boolean,
  uniqueReference: (span: SourceSpan, id: string) => boolean,
  currentBinding: (span: SourceSpan, required?: boolean) => boolean, correcting: boolean,
  link: (key: string, binding: PageBinding) => void) {
  function copy({ file, start, end }: SourceSpan) {
    check(selected.has(file))
    const span = Object.freeze({ file, start, end })
    spanKey(span)
    return span
  }
  const pages = new Map<string, PageSite>()
  const detached = new Set<string>()
  const owners = new Map<string, PageSite | undefined>()
  for (const raw of client.pages) {
    const { declaration, span, setupSpan, route } = raw
    const key = spanKey(declaration)
    check(!pages.has(key) && resolve(declaration) && ordered(declaration, span))
    const positions = [declaration, span, setupSpan]
    const hooks = raw.hooks.map(({ name, span }, i) => {
      check(["onLoad", "onShow", "onHide", "onDispose"].includes(name) && inside(setupSpan, span) &&
        (!i || ordered(raw.hooks[i - 1]!.span, span)))
      positions.push(span)
      return Object.freeze({ name, span: copy(span) })
    })
    let address: Route | undefined
    if (route) {
      check(inside(span, route.span) && inside(route.span, route.pathSpan))
      positions.push(route.span, route.pathSpan)
      // 入参与结果分开声明，可以同名，各自的整项和路径不能重叠。
      const fields = (items: Route["params"]) => {
        const names = new Set<string>()
        for (const [i, { name, span }] of items.entries()) {
          check(typeof name === "string" && name && !names.has(name) && inside(route.span, span) &&
            (!i || ordered(items[i - 1]!.span, span)))
          names.add(name)
          positions.push(span)
        }
      }
      fields(route.params)
      const params = Object.freeze(route.params.map(({ name, span, rawName }) => {
        check(rawName === undefined || (typeof rawName === "string" && rawName.length > 0))
        return Object.freeze({ name, span: copy(span), ...(rawName && { rawName }) })
      }))
      let result: Route["result"]
      if (route.result !== undefined) {
        fields(route.result)
        const all = [route.pathSpan, ...params.map(p => p.span), ...route.result.map(p => p.span)]
        all.sort((a, b) => a.start - b.start)
        check(route.result.length && all.every((site, i) => !i || ordered(all[i - 1]!, site)))
        result = Object.freeze(route.result.map(({ name, span, nameSpan, rawName }) => {
          const token = rawName ?? name
          check(typeof token === "string" && nameSpan && nameSpan.file === span.file && nameSpan.start === span.start &&
            nameSpan.end < span.end && nameSpan.end - nameSpan.start === token.length)
          return Object.freeze({ name, span: copy(span), nameSpan: copy(nameSpan), ...(rawName && { rawName }) })
        }))
      }
      address = Object.freeze({ span: copy(route.span), pathSpan: copy(route.pathSpan),
        params, ...(result && { result }) })
    }
    const parameterBindings = raw.parameterBindings?.map(({ keySpan, bindingSpan }, i, all) => {
      check(address && inside(setupSpan, keySpan) && inside(setupSpan, bindingSpan) &&
        ordered(keySpan, bindingSpan) && (!i || ordered(all[i - 1]!.bindingSpan, keySpan)))
      return Object.freeze({ keySpan: copy(keySpan), bindingSpan: copy(bindingSpan) })
    })
    // 具名 setup 的声明可以在函数体之外。只沿本次页面实参的唯一引用核对。
    let setupReference: PageSite["setupReference"]
    if (raw.setupReference !== undefined) {
      const use = copy(raw.setupReference.span), target = copy(raw.setupReference.declaration)
      check(inside(span, use) && (!route || !inside(route.span, use)) &&
        !inside(span, setupSpan) && target.file === setupSpan.file)
      const fn = resolve(target)
      if (!fn || !uniqueReference(use, fn.id)) detached.add(key)
      setupReference = Object.freeze({ span: use, declaration: target })
      positions.push(use, target)
    }
    const page = Object.freeze({ declaration: copy(declaration), span: copy(span), setupSpan: copy(setupSpan),
      ...(setupReference && { setupReference }),
      hooks: Object.freeze(hooks), ...(address && { route: address }),
      ...(parameterBindings?.length && { parameterBindings: Object.freeze(parameterBindings) }) })
    pages.set(key, page)
    // 多页可复用同一 setup，不能据此给闭包指定唯一来源。
    const setup = spanKey(setupSpan)
    owners.set(setup, owners.has(setup) ? undefined : page)
    if (detached.has(key)) continue
    for (const site of positions) link(spanKey(site), { kind: "clientPage", page })
  }
  for (const entry of client.routes) {
    const route = pages.get(spanKey(entry.declaration))?.route
    check(route && !route.result)
  }
  const calls = new Set<string>()
  function owner(source: SourceSpan, span: SourceSpan) {
    const page = pages.get(spanKey(source))
    check(page && owners.get(spanKey(page.setupSpan)) === page && inside(page.setupSpan, span))
    return page
  }
  // 对象及其展开可位于调用外。字段按当前声明核对，不合并共享同一属性的各次调用。
  function supplied(fields: NavigationSite["params"], declarations: Route["params"],
    positions: SourceSpan[]) {
    const required = new Map(declarations.map(p => [p.name, p.span]))
    const values = fields.map(({ name, span, valueSpan }) => {
      const field = required.get(name)
      check(field && span.file === valueSpan.file && span.start <= valueSpan.start && span.end === valueSpan.end)
      required.delete(name)
      positions.push(field, span, valueSpan)
      return Object.freeze({ name, span: copy(span), valueSpan: copy(valueSpan) })
    })
    check(!required.size)
    return Object.freeze(values)
  }
  // 只核对编译器给出的转交引用。后续常量可在调用外，直连 SDK 无需工作区引用。
  function transfers(refs: readonly SourceSpan[] | undefined, span: SourceSpan, positions: SourceSpan[]) {
    if (refs === undefined) return {}
    check(Array.isArray(refs) && refs.length)
    const first = refs[0]!
    check(first.file === span.file && first.start >= span.start && first.end < span.end)
    const references = refs.map(copy)
    if (!refs.every(ref => currentBinding(ref, true))) return
    positions.push(...references)
    return { references: Object.freeze(references) }
  }
  for (const raw of client.navigations ?? []) {
    const { span, routeSpan, target, source, awaitSpan } = raw
    const route = pages.get(spanKey(target))?.route
    const symbol = resolve(target)
    check(route && symbol && inside(span, routeSpan) && !calls.has(spanKey(span)))
    // 初始资料必须自洽。单独更正某一引用时，其余调用仍有独立依据。
    if (!refersToPage(symbol, routeSpan)) {
      check(correcting)
      continue
    }
    calls.add(spanKey(span))
    const positions = [span, routeSpan, target, route.span, route.pathSpan]
    if (route.result) {
      check(source && awaitSpan && awaitSpan.file === span.file && awaitSpan.start < span.start && span.end <= awaitSpan.end)
      positions.push(awaitSpan, ...route.result.map(field => field.span))
    } else check(awaitSpan === undefined)
    if (source) {
      owner(source, awaitSpan ?? span)
      if (detached.has(spanKey(source))) continue
      positions.push(source)
    }
    const params = supplied(raw.params, route.params, positions)
    const via = transfers(raw.references, span, positions)
    if (!via) continue
    const navigation = Object.freeze({ span: copy(span), routeSpan: copy(routeSpan), target: copy(target), ...via,
      ...(source && { source: copy(source) }), ...(awaitSpan && { awaitSpan: copy(awaitSpan) }), params })
    for (const key of new Set(positions.map(spanKey))) link(key, { kind: "clientNavigation", navigation })
  }
  for (const { span, source, fields, references } of client.finishes ?? []) {
    const { route } = owner(source, span)
    check(route?.result && !calls.has(spanKey(span)))
    if (detached.has(spanKey(source))) continue
    calls.add(spanKey(span))
    const positions = [span, source, route.span, route.pathSpan]
    const values = supplied(fields, route.result, positions)
    const via = transfers(references, span, positions)
    if (!via) continue
    const finish = Object.freeze({ span: copy(span), source: copy(source), fields: values, ...via })
    for (const key of new Set(positions.map(spanKey))) link(key, { kind: "clientFinish", finish })
  }
  return detached
}
