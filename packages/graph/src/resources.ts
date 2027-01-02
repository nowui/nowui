import type { ClientFacts, Declaration, ResourceFacts, SourceSpan } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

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
  uniqueReference: (span: SourceSpan) => boolean, currentSpread: (span: SourceSpan) => boolean,
  link: (key: string, binding: ResourceBinding) => void) {
  const facts = client.resources
  const file = "src/resources/index.d.ts"
  function copy(span: SourceSpan) {
    check(span)
    return Object.freeze({ file: span.file, start: span.start, end: span.end })
  }
  const entries = new Map<string, Entry>()
  const refs = new Map<string, { resource: Entry; span: SourceSpan } | null>()
  const sites = (entry: Entry) => [entry.span, entry.widthSpan, entry.heightSpan, entry.directionalSpan, entry.declaration]
  if (facts !== undefined) {
    check(facts && facts.declaration.file === file && selected.has(file) && facts.declaration.start === 0 &&
      typeof facts.digest === "string" && /^[a-f0-9]{64}$/.test(facts.digest) && facts.entries.length)
    for (const entry of facts.entries) {
      const { name, kind, sha256, width, height, directional } = entry
      const declaration = copy(entry.declaration)
      const span = copy(entry.span)
      const symbol = resolve(declaration)
      check(symbol && symbol.name === name && /^[A-Za-z][A-Za-z0-9]*$/.test(name) &&
        declaration.file === file && declaration.start > 0 &&
        declaration.end < facts.declaration.end && span.file === "src/resources/catalog.json" &&
        !entries.has(name) && (kind === "icon" || kind === "image") &&
        typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256) &&
        Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
        typeof directional === "boolean")
      const widthSpan = copy(entry.widthSpan), heightSpan = copy(entry.heightSpan)
      const directionalSpan = copy(entry.directionalSpan)
      check(directionalSpan.end - directionalSpan.start === (directional ? 4 : 5))
      const resource = Object.freeze({ name, kind, declaration, span, sha256, width, height, directional,
        widthSpan, heightSpan, directionalSpan })
      entries.set(name, resource)
      // 属性访问与末端成员共用终点。保留歧义，不能用后一个引用覆盖前一个。
      for (const ref of uses(symbol.id)) {
        const key = ref.file + ":" + ref.end
        refs.set(key, refs.has(key) ? null : { resource, span: ref })
      }
      const record = Object.freeze({ kind: "clientResource" as const, digest: facts.digest,
        declaration: copy(facts.declaration), resource })
      for (const site of [facts.declaration, ...sites(resource)]) link(spanKey(site), record)
    }
    // 实际选用次序与清单次序可以不同。三个原值须在本项键之后，不能跨到下一项。
    let end = 0
    for (const entry of [...entries.values()].sort((a, b) => a.span.start - b.span.start)) {
      const values = [entry.widthSpan, entry.heightSpan, entry.directionalSpan].sort((a, b) => a.start - b.start)
      check(entry.span.start > end && ordered(entry.span, ...values))
      end = values[2]!.end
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
        const span = copy(raw.span)
        const match = refs.get(span.file + ":" + span.end)
        check(match && match.resource.name === raw.name && uniqueReference(match.span) &&
          match.resource.kind === (name === "Image" ? "image" : "icon") &&
          span.start < match.span.start && span.file === field.valueSpan.file &&
          field.valueSpan.start <= span.start && span.end <= field.valueSpan.end)
        used.add(raw.name)
        // 原成员仍有声明。失效展开不能再把该成员关联到这个标签。
        if (attr.kind === "spread" && !currentSpread(attr.valueSpan)) continue
        const use = Object.freeze({ name: raw.name, span, attributeSpan: copy(field.span) })
        const record = Object.freeze({ kind: "clientResourceUse" as const, digest: facts.digest,
          declaration: copy(facts.declaration), resource: match.resource, tagSpan: copy(tagSpan), attribute: slot, use })
        const positions = [...sites(match.resource), span, match.span,
          field.span, field.nameSpan, field.valueSpan, tagSpan]
        for (const key of new Set(positions.map(spanKey))) link(key, record)
      }
    }
  }
  check(index === (facts?.uses.length ?? 0) && used.size === entries.size)
}
