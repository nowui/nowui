import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { count, exactNumber, list, location, record } from "./evidence.js"
import { spanKey } from "./locations.js"

export type SourceBasis = {
  revision: string
  sources: readonly { file: string; length: number; sha256: string }[]
  buildId: string
  sourceMapSha256: string
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("客户端产物与受信构建或源码版本不符")
}

export function hash(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex")
}

export function read(bytes: Uint8Array) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  const data = record(JSON.parse(raw, exactNumber))
  check(JSON.stringify(data) === raw)
  return data
}

// 宿主独立确认同一次编写修订和源码清单。编写修订与前端原件摘要是两种身份。
export function clientArtifact(graph: SourceGraph, basis: SourceBasis, web: boolean,
  files: { plan: Uint8Array; sourceMap: Uint8Array }) {
  check(hash(files.sourceMap) === basis.sourceMapSha256)
  const plan = read(files.plan), origin = record(plan.origin)
  check(plan.kind === (web ? "webDocument" : "appNavigation") && plan.buildId === basis.buildId &&
    hash(JSON.stringify({ ...plan, buildId: "" })) === basis.buildId && isDeepStrictEqual(origin.sources, basis.sources))
  const lengths = new Map(basis.sources.map(s => [s.file, count(s.length)]))
  check(lengths.size === basis.sources.length)
  function checkSpan(span: SourceSpan) {
    spanKey(span)
    check(span.end <= (lengths.get(span.file) ?? 0))
  }
  function bindings(span: SourceSpan) {
    checkSpan(span)
    const [result] = graph.query({ revision: basis.revision, roots: [{ span }] }).results
    if (result?.kind === "gap" && result.reason === "span-not-found") return []
    check(result?.kind === "bindings")
    return result.bindings
  }
  check(bindings(location(origin.entry)).some(b => b.kind === "clientEntry" &&
    b.target === (web ? "web" : "app") && b.applicationId === record(origin.application).id &&
    b.sdk.abi === record(origin.sdk).abi && b.theme.digest === record(origin.theme).digest))
  return { plan, origin, map: read(files.sourceMap), bindings, checkSpan }
}

// 目标页可以直接读取形参属性，也可以解构后引用局部声明。更正引用后逐处重核。
export function parameterRead(bindings: ReturnType<typeof clientArtifact>["bindings"],
  page: Record<string, unknown>, reference: Record<string, unknown>) {
  const parameter = record(page.parameter), property = location(parameter.span)
  const binding = location(parameter.bindingSpan), field = location(reference.fieldSpan)
  const span = location(reference.expressionSpan), owner = location(page.declaration)
  const same = (a: SourceSpan, b: SourceSpan) => spanKey(a) === spanKey(b)
  const inside = (a: SourceSpan, b: SourceSpan) => a.file === b.file && a.start < b.start && b.end < a.end
  const declared = bindings(property).some(b => b.kind === "clientPage" && same(b.page.declaration, owner) &&
    inside(b.page.setupSpan, binding) && b.page.route?.params.some(p => p.name === parameter.name && same(p.span, property)))
  if (!declared) return

  function target(at: SourceSpan) {
    const refs = bindings(at).filter(b => b.kind === "reference" || b.kind === "missing-declaration")
    if (refs.length !== 1 || refs[0]?.kind !== "reference") return
    const declaration = refs[0].declaration
    const defs = bindings(declaration.span).filter(b => b.kind === "declaration")
    if (defs.length === 1 && defs[0]?.kind === "declaration" && defs[0].declaration.id === declaration.id) return declaration
  }
  const use = target(field)
  if (!use) return
  if (parameter.destructureSpan !== undefined) {
    if (reference.receiverSpan === undefined && inside(location(parameter.destructureSpan), binding) &&
      same(span, field) && same(use.span, binding)) return { direct: true as const }
    return
  }
  const receiver = location(reference.receiverSpan)
  const source = target(receiver)
  // 属性位置覆盖整个声明，当前引用必须指向该声明起点的字段标识符。
  if (source && same(source.span, binding) && receiver.file === span.file && receiver.start === span.start &&
    receiver.end <= field.start && field.file === span.file && field.end === span.end &&
    use.name === parameter.name && use.span.file === property.file && use.span.start === property.start &&
    use.span.end <= property.end) return { direct: false as const, field }
}

// 两类产物沿同一棵已核布局树按前序定位。容器指标签，文本指原正文。
export function visitLayout(raw: unknown, add: (kind: string, source: unknown, node: Record<string, unknown>) => void) {
  const node = record(raw)
  if (node.kind === "text") return add("text", node.valueSpan, node)
  check(node.kind === "row" || node.kind === "column" || node.kind === "expanded")
  add(node.kind, node.tagSpan, node)
  for (const child of list(node.children)) visitLayout(child, add)
}
