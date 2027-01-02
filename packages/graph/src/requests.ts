import type { ClientFacts, ConsumerCall, RequestSite, SourceSpan } from "@nowui/compiler"
import { spanKey } from "./locations.js"
import { location } from "./evidence.js"

type Origin = RequestSite["origins"][number]
type Step = Origin["via"][number]
export type RequestBinding = { kind: "clientRequest"; span: SourceSpan; origin: Origin }

function check(value: unknown): asserts value {
  if (!value) throw new Error("请求来源与本端回调或同次消费位置不符")
}

export type MatchOrigin = (origin: Origin, call: SourceSpan) => boolean

function copyReferences(refs: readonly SourceSpan[] | undefined, selected: ReadonlySet<string>) {
  return refs && Object.freeze(refs.map(ref => {
    check(selected.has(ref.file))
    spanKey(ref)
    return Object.freeze(location(ref))
  }))
}

// 每跳保留完整调用。括号或成员访问内的被调符号、实际转交的回调实参均由编译器定位。
function copyStep(step: Step, selected: ReadonlySet<string>) {
  const call = location(step)
  spanKey(call)
  function inside(raw: SourceSpan) {
    const span = location(raw)
    spanKey(span)
    check(span.file === call.file && call.start < span.start && span.end < call.end)
    return Object.freeze(span)
  }
  const calleeSpan = step.calleeSpan === undefined ? undefined : inside(step.calleeSpan)
  const argumentSpan = step.argumentSpan === undefined ? undefined : inside(step.argumentSpan)
  const calleeReferences = copyReferences(step.calleeReferences, selected)
  const argumentReferences = copyReferences(step.argumentReferences, selected)
  if (calleeSpan && argumentSpan) check(calleeSpan.end < argumentSpan.start)
  return Object.freeze({ ...call, ...(calleeSpan && { calleeSpan }), ...(argumentSpan && { argumentSpan }),
    ...(calleeReferences && { calleeReferences }), ...(argumentReferences && { argumentReferences }) })
}

// 仅随原文件索引收集这些位置，不按名字重找声明或将实参引用当作被调函数。
export function requestTargets(requests: ClientFacts["requests"]) {
  type Target = { span: SourceSpan; id: string }
  type Slot = { original?: Target | null; current?: Target | null }
  type Slots = { start: Map<number, Slot>; end: Map<number, Slot> }
  const files = new Map<string, Slots>()
  function watch(span: SourceSpan, edge: keyof Slots) {
    const slots = files.get(span.file) ?? { start: new Map(), end: new Map() }
    slots[edge].set(span[edge], {})
    files.set(span.file, slots)
  }
  // 被调函数和转交实参各有自己的首引用。仅省略 calleeSpan 时从整个调用的起点核对。
  function watchChain(span: SourceSpan | undefined, refs: readonly SourceSpan[] | undefined, wholeCall = false) {
    if (refs === undefined) {
      if (span) watch(span, "start")
      return
    }
    check(span && Array.isArray(refs) && refs.length > 1)
    const first = refs[0]!
    check(first.file === span.file && first.start === span.start &&
      (wholeCall ? first.end < span.end : first.end === span.end))
    for (const ref of refs) watch(ref, "start")
  }
  for (const request of requests ?? []) for (const origin of request.origins) {
    // 类型断言的末端可能指向另一个声明。编译器给出实际引用时，只沿这些原位核对。
    const refs = origin.handlerReferences
    if (refs === undefined) watch(origin.span, "end")
    else {
      check(origin.kind === "event" && Array.isArray(refs) && refs.length)
      const first = refs[0]!
      check(first.file === origin.span.file && origin.span.start <= first.start && first.end <= origin.span.end &&
        (refs.length > 1 || first.end < origin.span.end))
      for (const ref of refs) watch(ref, "start")
    }
    for (const step of origin.via) {
      watchChain(step.calleeSpan ?? step, step.calleeReferences, !step.calleeSpan)
      watchChain(step.argumentSpan, step.argumentReferences)
    }
  }
  function capture(file: string) {
    const slots = files.get(file)
    if (!slots) return
    const found = new Map<Slot, Target | null>()
    function record(slot: Slot | undefined, span: SourceSpan, id: string) {
      if (slot) found.set(slot, found.has(slot) ? null : { span, id })
    }
    return {
      add(span: SourceSpan, id: string) {
        record(slots.start.get(span.start), span, id)
        record(slots.end.get(span.end), span, id)
      },
      publish() {
        for (const group of [slots.start, slots.end]) for (const slot of group.values()) {
          slot.current = found.get(slot) ?? null
          if (slot.original === undefined) slot.original = slot.current
        }
      },
    }
  }
  function unchanged(span: SourceSpan, edge: keyof Slots) {
    const slot = files.get(span.file)?.[edge].get(span[edge])
    const before = slot?.original, after = slot?.current
    if (before && after && before.id === after.id && before.span.start === after.span.start &&
      before.span.end === after.span.end) return before.span
  }
  function matchesReference(span: SourceSpan) {
    return unchanged(span, "start")?.end === span.end
  }
  function matchesStep(step: Step) {
    const { calleeSpan, argumentSpan, calleeReferences, argumentReferences } = step
    const callee = unchanged(calleeSpan ?? step, "start")
    if (!callee || callee.end >= step.end || (calleeSpan && callee.end !== calleeSpan.end)) return false
    if (calleeReferences && !calleeReferences.every(matchesReference)) return false
    return !argumentSpan || (callee.end < argumentSpan.start &&
      (argumentReferences ? argumentReferences.every(matchesReference) : matchesReference(argumentSpan)))
  }
  function matches({ span, via, handlerReferences }: Origin, call: SourceSpan) {
    if (!via.every(matchesStep)) return false
    if (handlerReferences) return handlerReferences.every(matchesReference)
    // 只校验已给出的路径。若首跳在回调外，须另有该回调的原绑定。
    const first = via[0] ?? call
    const inline = span.file === first.file && span.start < first.start && first.end <= span.end
    if (!inline) {
      const callback = unchanged(span, "end")
      if (!callback || callback.start < span.start) return false
    }
    return true
  }
  return { capture, matches }
}

const sdkEvents = new Map([
  ["Button", ["onClick"]], ["Form", ["onSubmit"]], ["Dialog", ["onConfirm", "onCancel"]],
  ["Input", ["onChange"]], ["Switch", ["onChange"]], ["RadioGroup", ["onChange"]], ["CheckboxGroup", ["onChange"]],
  ["DatePicker", ["onChange"]], ["TimePicker", ["onChange"]], ["InputNumber", ["onChange"]],
])

export function requestSites(client: ClientFacts, selected: ReadonlySet<string>, calls: ReadonlyMap<string, ConsumerCall>,
  matches: MatchOrigin, currentSpread: (span: SourceSpan) => boolean,
  detached: ReadonlySet<string>, link: (key: string, binding: RequestBinding) => void) {
  if (client.requests === undefined) return
  check(client.requests.length && client.requests.length === calls.size)
  // 同一个钩子可由多个页面引用。最后一个页面撤下时才撤掉这条来源。
  const hooks = new Map<string, boolean>()
  for (const page of client.pages) {
    const current = !detached.has(spanKey(page.declaration))
    for (const hook of page.hooks) {
      const key = spanKey(hook.span)
      hooks.set(key, current || hooks.get(key) === true)
    }
  }
  const events = new Map<string, boolean>()
  for (const c of client.components) {
    if (c.origin.kind !== "sdk") continue
    const names = sdkEvents.get(c.name)
    if (!names) continue
    // 失效展开及其可能覆盖的前项待核。后写的事件或另一处有效展开仍可独立证明入口。
    let current = true
    for (let i = c.attributes.length - 1; i >= 0; i--) {
      const attr = c.attributes[i]!
      if (attr.kind === "spread" && attr.properties && !currentSpread(attr.valueSpan)) current = false
      for (const p of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
        if (!names.includes(p.name) || p.overriddenBy || p.uncertain) continue
        const key = spanKey(p.valueSpan)
        events.set(key, current || events.get(key) === true)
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
      check(kind === "event" || kind === "lifecycle")
      const current = (kind === "event" ? events : hooks).get(spanKey(span))
      check(current !== undefined)
      if (!current) continue
      const handlerReferences = copyReferences(raw.handlerReferences, selected)
      const via = Object.freeze(raw.via.map(step => {
        check(selected.has(step.file))
        return copyStep(step, selected)
      }))
      if (!matches(raw, call.span)) continue
      const origin = Object.freeze({ kind, span, via, ...(handlerReferences && { handlerReferences }) })
      // 调用身份和参数位置只保留在 clientCall。路径顺序取自本次编译，不能靠区间嵌套还原。
      const binding = { kind: "clientRequest" as const, span: call.span, origin }
      const sites = [span, call.span, call.requestSpan, call.operationSpan, call.inputSpan]
      for (const ref of handlerReferences ?? []) sites.push(ref)
      for (const step of via) {
        sites.push(step)
        if (step.calleeSpan) sites.push(step.calleeSpan)
        if (step.argumentSpan) sites.push(step.argumentSpan)
        for (const ref of step.calleeReferences ?? []) sites.push(ref)
        for (const ref of step.argumentReferences ?? []) sites.push(ref)
      }
      for (const k of new Set(sites.map(spanKey))) link(k, binding)
    }
  }
}
