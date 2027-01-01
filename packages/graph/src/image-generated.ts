import { isDeepStrictEqual as equal } from "node:util"
import type { ResourceFacts, SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, type SourceBasis } from "./artifact.js"
import { count, list, location, record, text } from "./evidence.js"
import { matchGenerated, type GeneratedQuery } from "./generated.js"

type Member = Pick<ResourceFacts["entries"][number], "name" | "sha256" | "width" | "height" | "directional"> & { file: string }
type Approval = { generation: number; buildId: string; archiveSha256: string; source: Member; fallback?: Member }
type Files = {
  plan: Uint8Array
  input: Uint8Array
  sourceMap: Uint8Array
  generated: ReadonlyMap<string, Uint8Array>
  host: { signal: AbortSignal; generation: number; archiveSha256: string; source: Uint8Array; fallback?: Uint8Array }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("静态图片与本次批准、原件或生成位置不符")
}

function imageFiles(image: Record<string, unknown>, approval: Approval, files: Files) {
  const sites: { kind: string; span: SourceSpan }[] = []
  const fragments = new Map<string, string>()
  function add(kind: string, at: unknown, fragment: string) {
    sites.push({ kind, span: location(at) })
    fragments.set(kind, fragment)
  }
  add("image", image.tagSpan, "img")
  for (const kind of ["width", "height"]) {
    const size = record(image[kind]), value = count(size.value)
    check(value > 0 && value <= 4096)
    add(kind, size.valueSpan, String(value))
  }
  if (image.decorative !== undefined) add("decorative", image.decorative, '""')
  else {
    const label = record(image.accessibilityLabel), value = text(label.value)
    check(!/[\0\r]/u.test(value))
    add("accessibilityLabel", label.valueSpan, value)
  }

  const paths = new Map<string, typeof sites>([["app/base.css", []], ["app/layout.jsx", []], ["app/page.jsx", []]])
  paths.set(image.fallback ? "app/Picture.jsx" : "app/page.jsx", sites)
  const entries = list(record(image.resources).entries).map(record)
  // JSX 的回退分支在前。逐一按原成员核准，只有生成文件可以按内容去重。
  for (const role of ["fallback", "source"] as const) {
    const member = approval[role], original = files.host[role]
    if (image[role] === undefined) {
      check(member === undefined && original === undefined)
      continue
    }
    const use = record(image[role]), entry = entries.find(e => e.name === use.name)
    check(entry && member && original)
    const { name, file, sha256, width, height, directional } = entry
    check(equal(member, { name, file, sha256, width, height, directional }) && member.file.endsWith(".svg"))
    const url = "/images/" + member.sha256 + ".svg", path = "public" + url
    const bytes = files.generated.get(path)
    check(bytes && Buffer.compare(bytes, original) === 0)
    paths.set(path, [])
    add(role, use.span, JSON.stringify(url))
  }
  function verify(kind: string, _index: number, fragment: string) {
    if (kind === "accessibilityLabel") {
      check(fragment.startsWith('"') && fragment.endsWith('"') && !/[<>&\u2028\u2029]/u.test(fragment))
      fragment = JSON.parse(fragment)
    }
    check(fragment === fragments.get(kind))
  }
  return { sites, files: paths, complete: true, layout: false, verify }
}

// 宿主独立核准公开分发和本次归档，按各自用途交付原件。生成映射不能替代批准。
export function imageGenerated(graph: SourceGraph, files: Files,
  current: () => (SourceBasis & { target: "browser"; signal: AbortSignal; approval: Approval }) | undefined) {
  return bindArtifact(current, (basis, signal, query: GeneratedQuery) => {
    const { host, generated, sourceMap } = files
    const { approval } = basis
    check(basis.target === "browser" && host.signal === signal && approval.buildId === basis.buildId &&
      count(approval.generation) > 0 && host.generation === approval.generation &&
      /^[a-f0-9]{64}$/.test(text(approval.archiveSha256)) && host.archiveSha256 === approval.archiveSha256 &&
      hash(sourceMap) === basis.sourceMapSha256)
    const originals = new Map([[approval.source.file, host.source]])
    if (approval.fallback) {
      check(host.fallback)
      const prior = originals.get(approval.fallback.file)
      check(!prior || Buffer.compare(prior, host.fallback) === 0)
      originals.set(approval.fallback.file, host.fallback)
    }
    const { body } = clientInput(graph, { ...basis, target: "web" }, { plan: files.plan, input: files.input, originals })
    return matchGenerated(basis, read(sourceMap), generated, imageFiles(record(body.image), approval, files), query)
  })
}
