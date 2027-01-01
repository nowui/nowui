import type { ClientFacts, Declaration, NavigationSite, PageSite, SourceSpan } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

export type PageBinding =
  | { kind: "clientPage"; page: PageSite }
  | { kind: "clientNavigation"; navigation: NavigationSite }

function check(value: unknown): asserts value {
  if (!value) throw new Error("页面、生命周期或导航参数与本端实际声明不符")
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.end < outer.end
}

export function pageSites(client: ClientFacts, selected: ReadonlySet<string>,
  resolve: (span: SourceSpan) => Declaration | undefined, uses: (id: string) => readonly SourceSpan[],
  link: (key: string, binding: PageBinding) => void) {
  function copy({ file, start, end }: SourceSpan) {
    check(selected.has(file))
    const span = Object.freeze({ file, start, end })
    spanKey(span)
    return span
  }
  const pages = new Map<string, PageSite>()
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
    const names = new Set<string>()
    const params = route?.params.map(({ name, span }, i) => {
      check(typeof name === "string" && name && !names.has(name) && inside(route.span, span) &&
        (!i || ordered(route.params[i - 1]!.span, span)))
      names.add(name)
      positions.push(span)
      return Object.freeze({ name, span: copy(span) })
    })
    if (route) {
      check(inside(span, route.span) && inside(route.span, route.pathSpan))
      positions.push(route.span, route.pathSpan)
    }
    const page = Object.freeze({ declaration: copy(declaration), span: copy(span), setupSpan: copy(setupSpan),
      hooks: Object.freeze(hooks), ...(route && { route: Object.freeze({
        span: copy(route.span), pathSpan: copy(route.pathSpan), params: Object.freeze(params!),
      }) }) })
    pages.set(key, page)
    // 多页可复用同一 setup，不能据此给闭包指定唯一来源。
    const setup = spanKey(setupSpan)
    owners.set(setup, owners.has(setup) ? undefined : page)
    for (const site of positions) link(spanKey(site), { kind: "clientPage", page })
  }
  for (const route of client.routes) check(pages.get(spanKey(route.declaration))?.route)
  const calls = new Set<string>()
  const references = new Map<string, Map<string, number>>()
  for (const raw of client.navigations ?? []) {
    const { span, routeSpan, target, source } = raw
    const route = pages.get(spanKey(target))?.route
    const symbol = resolve(target)
    check(route && symbol && inside(span, routeSpan) && !calls.has(spanKey(span)))
    let refs = references.get(symbol.id)
    if (!refs) {
      refs = new Map(uses(symbol.id).map(ref => [ref.file + ":" + ref.start, ref.end]))
      references.set(symbol.id, refs)
    }
    const end = refs.get(routeSpan.file + ":" + routeSpan.start)
    check(end !== undefined && end < routeSpan.end)
    calls.add(spanKey(span))
    const positions = [span, routeSpan, target, route.span, route.pathSpan]
    if (source) {
      const page = pages.get(spanKey(source))
      check(page && owners.get(spanKey(page.setupSpan)) === page && inside(page.setupSpan, span))
      positions.push(source)
    }
    // 参数对象及其展开可在调用外，复用同一属性的各次调用分别保留。
    const required = new Map(route.params.map(p => [p.name, p.span]))
    const params = raw.params.map(({ name, span, valueSpan }) => {
      const field = required.get(name)
      check(field && span.file === valueSpan.file && span.start <= valueSpan.start && span.end === valueSpan.end)
      required.delete(name)
      positions.push(field, span, valueSpan)
      return Object.freeze({ name, span: copy(span), valueSpan: copy(valueSpan) })
    })
    check(!required.size)
    const navigation = Object.freeze({ span: copy(span), routeSpan: copy(routeSpan), target: copy(target),
      ...(source && { source: copy(source) }), params: Object.freeze(params) })
    for (const key of new Set(positions.map(spanKey))) link(key, { kind: "clientNavigation", navigation })
  }
}
