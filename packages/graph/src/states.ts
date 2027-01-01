import type { ClientFacts, Declaration, SourceSpan, StateSite } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

export type StateBinding = { kind: "clientState"; state: StateSite; binding?: SourceSpan }

function check(value: unknown): asserts value {
  if (!value) throw new Error("状态调用、初值或局部绑定与所属页面或组件不符")
}

export function stateSites(client: ClientFacts, resolve: (s: SourceSpan) => Declaration | undefined,
  uses: (id: string) => readonly SourceSpan[], link: (key: string, binding: StateBinding) => void) {
  if (client.states === undefined) return
  check(client.states.length)
  const pages = new Map(client.pages.map(p => [spanKey(p.declaration), p.setupSpan]))
  const components = new Set(client.components.flatMap(c =>
    c.origin.kind === "source" ? [spanKey(c.origin.declaration)] : []))
  const previous = new Map<string, number>()
  const copy = ({ file, start, end }: SourceSpan) => Object.freeze({ file, start, end })
  for (const { owner, span, initialSpan, bindings } of client.states) {
    const key = spanKey(owner)
    const setup = pages.get(key)
    const first = bindings[0] ?? span
    check(resolve(owner) && (setup
      ? setup.file === span.file && setup.start < first.start && span.end < setup.end
      : components.has(key) && ordered(owner, first)))
    check((previous.get(span.file) ?? 0) <= first.start && (!bindings.length || ordered(first, ...bindings.slice(1), span)))
    previous.set(span.file, span.end)
    check(initialSpan.file === span.file && span.start < initialSpan.start && initialSpan.end < span.end)
    const state = Object.freeze({ owner: copy(owner), span: copy(span), initialSpan: copy(initialSpan),
      bindings: Object.freeze(bindings.map(copy)) })
    for (const site of [owner, span, initialSpan]) link(spanKey(site), { kind: "clientState", state })
    // 解构可以跳项，也可以整体绑定。只认实际声明和引用，不按绑定序号推断读写。
    for (const binding of state.bindings) {
      const declaration = resolve(binding)
      check(declaration)
      const site = { kind: "clientState" as const, state, binding }
      link(spanKey(binding), site)
      for (const ref of uses(declaration.id)) {
        check(ref.file === span.file && (!setup || setup.start < ref.start && ref.end < setup.end))
        link(spanKey(ref), site)
      }
    }
  }
}
