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

// 两类产物沿同一棵已核布局树按前序定位。容器指标签，文本指原正文。
export function visitLayout(raw: unknown, add: (kind: string, source: unknown, node: Record<string, unknown>) => void) {
  const node = record(raw)
  if (node.kind === "text") return add("text", node.valueSpan, node)
  check(node.kind === "row" || node.kind === "column" || node.kind === "expanded")
  add(node.kind, node.tagSpan, node)
  for (const child of list(node.children)) visitLayout(child, add)
}
