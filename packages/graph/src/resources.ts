import type { ClientFacts, Declaration, ResourceFacts, SourceSpan } from "@nowui/compiler"
import { spanKey } from "./locations.js"

type Entry = ResourceFacts["entries"][number]
export type ResourceBinding = { digest: string; declaration: SourceSpan; resource: Entry } & (
  | { kind: "clientResource" }
  | { kind: "clientResourceUse"; tagSpan: SourceSpan; attribute: string; use: ResourceFacts["uses"][number] }
)

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("资源来源与本端选用声明、组件属性或实际引用不符")
}

// 编译器已读原件。只沿本端 SDK 的实际属性核对来源，不推断加载、回退或交付。
export function resourceSites(client: ClientFacts, selected: ReadonlySet<string>,
  resolve: (span: SourceSpan) => Declaration | undefined, uses: (id: string) => readonly SourceSpan[],
  link: (key: string, binding: ResourceBinding) => void) {
  const facts = client.resources
  const file = "src/resources/index.d.ts"
  const copy = ({ file, start, end }: SourceSpan) => Object.freeze({ file, start, end })
  const entries = new Map<string, { resource: Entry; refs: Map<string, SourceSpan> }>()
  if (facts !== undefined) {
    check(facts && facts.declaration.file === file && selected.has(file) && facts.declaration.start === 0 &&
      typeof facts.digest === "string" && /^[a-f0-9]{64}$/.test(facts.digest) && facts.entries.length)
    const seen = new Set<string>()
    for (const entry of facts.entries) {
      const { name, kind, sha256 } = entry
      const declaration = copy(entry.declaration)
      const span = copy(entry.span)
      const symbol = resolve(declaration)
      check(symbol && symbol.name === name && /^[A-Za-z][A-Za-z0-9]*$/.test(name) &&
        declaration.file === file && declaration.start > 0 &&
        declaration.end < facts.declaration.end && span.file === "src/resources/catalog.json" &&
        !seen.has(spanKey(span)) && !entries.has(name) && (kind === "icon" || kind === "image") &&
        typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256))
      seen.add(spanKey(span))
      const refs = new Map<string, SourceSpan>()
      for (const ref of uses(symbol.id)) refs.set(ref.file + ":" + ref.end, ref)
      const resource = Object.freeze({ name, kind, declaration, span, sha256 })
      entries.set(name, { resource, refs })
      const record = Object.freeze({ kind: "clientResource" as const, digest: facts.digest,
        declaration: copy(facts.declaration), resource })
      for (const site of [facts.declaration, span, declaration]) link(spanKey(site), record)
    }
  }
  let index = 0
  const used = new Set<string>()
  for (const { name, origin, attributes, tagSpan } of client.components) {
    if (origin.kind !== "sdk" || !["Button", "Icon", "Image"].includes(name)) continue
    const slots = name === "Button" ? ["icon"] : name === "Image" ? ["source", "fallback"] : ["source"]
    for (const attr of attributes) {
      for (const field of attr.kind === "property" ? [attr] : attr.properties ?? []) {
        const slot = field.name
        if (!slots.includes(slot)) continue
        const raw = facts?.uses[index++]
        check(facts && raw && !field.uncertain && spanKey(raw.attributeSpan) === spanKey(field.span))
        const entry = entries.get(raw.name)
        const span = copy(raw.span)
        const ref = entry?.refs.get(span.file + ":" + span.end)
        check(entry && entry.resource.kind === (name === "Image" ? "image" : "icon") &&
          ref && span.start < ref.start && span.file === field.valueSpan.file &&
          field.valueSpan.start <= span.start && span.end <= field.valueSpan.end)
        used.add(raw.name)
        const use = Object.freeze({ name: raw.name, span, attributeSpan: copy(field.span) })
        const record = Object.freeze({ kind: "clientResourceUse" as const, digest: facts.digest,
          declaration: copy(facts.declaration), resource: entry.resource, tagSpan: copy(tagSpan), attribute: slot, use })
        const positions = [entry.resource.span, entry.resource.declaration, span, ref,
          field.span, field.nameSpan, field.valueSpan, tagSpan]
        for (const key of new Set(positions.map(spanKey))) link(key, record)
      }
    }
  }
  check(index === (facts?.uses.length ?? 0) && used.size === entries.size)
}
