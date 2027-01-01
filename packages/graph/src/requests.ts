import type { ClientFacts, ConsumerCall, RequestSite, SourceSpan } from "@nowui/compiler"
import { spanKey } from "./locations.js"
import { location } from "./evidence.js"

type Origin = RequestSite["origins"][number]
export type RequestBinding = { kind: "clientRequest"; span: SourceSpan; origin: Origin }

function check(value: unknown): asserts value {
  if (!value) throw new Error("请求来源与本端回调或同次消费位置不符")
}

export function requestSites(client: ClientFacts, selected: ReadonlySet<string>, calls: ReadonlyMap<string, ConsumerCall>,
  link: (key: string, binding: RequestBinding) => void) {
  if (client.requests === undefined) return
  check(client.requests.length && client.requests.length === calls.size)
  const hooks = new Set(client.pages.flatMap(p => p.hooks.map(h => spanKey(h.span))))
  const events = new Set<string>()
  for (const c of client.components) {
    if (c.origin.kind !== "sdk") continue
    const event = c.name === "Button" ? "onClick" : c.name === "Form" ? "onSubmit" :
      ["Input", "Switch", "RadioGroup", "CheckboxGroup"].includes(c.name) ? "onChange" : undefined
    if (!event) continue
    for (const attr of c.attributes) {
      for (const p of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
        if (p.name === event && !p.overriddenBy && !p.uncertain) events.add(spanKey(p.valueSpan))
      }
    }
  }
  const seen = new Set<string>()
  for (const site of client.requests) {
    const key = spanKey(site.span)
    const call = calls.get(key)
    check(call && !seen.has(key))
    seen.add(key)
    // 求值和逐行请求应由编译器拒绝。无已知来源仍保留独立调用位置。
    for (const raw of site.origins) {
      const { kind } = raw
      const span = Object.freeze(location(raw.span))
      check(kind === "event" ? events.has(spanKey(span)) : kind === "lifecycle" && hooks.has(spanKey(span)))
      const via = Object.freeze(raw.via.map(step => {
        check(selected.has(step.file))
        return Object.freeze(location(step))
      }))
      const origin = Object.freeze({ kind, span, via })
      // 调用身份和参数位置只保留在 clientCall。路径顺序取自本次编译，不能靠区间嵌套还原。
      const binding = { kind: "clientRequest" as const, span: call.span, origin }
      const sites = [span, ...via, call.span, call.requestSpan, call.operationSpan, call.inputSpan]
      for (const k of new Set(sites.map(spanKey))) link(k, binding)
    }
  }
}
