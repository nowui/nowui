import { isDeepStrictEqual as equal } from "node:util"
import type { ResourceFacts } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, type ArtifactCheck, type SourceBasis } from "./artifact.js"
import { count, list, location, record, text } from "./evidence.js"
import { matchGenerated, type GeneratedQuery } from "./generated.js"

type Member = Pick<ResourceFacts["entries"][number], "name" | "sha256" | "width" | "height" | "directional"> & { file: string }
type Target = "browser" | "wechat"
export type ImageApproval<T = Target> = { target: T; generation: number; buildId: string; archiveSha256: string; source: Member; fallback?: Member }
export type ImageFiles = {
  plan: Uint8Array
  input: Uint8Array
  sourceMap: Uint8Array
  host: { signal: AbortSignal; generation: number; archiveSha256: string; source: Uint8Array; fallback?: Uint8Array }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("静态图片与本次批准、原件或生成位置不符")
}

// 先按原用途核全两槽，随后逐项重核宿主。位置、名称和批准不能按文件或摘要合并。
export function imageInput(graph: SourceGraph, files: ImageFiles, basis: SourceBasis & {
  target: string; approval: ImageApproval<string>
}, guard: ArtifactCheck, web: boolean) {
  const { host, sourceMap } = files, { approval } = basis
  check(approval.target === basis.target && approval.buildId === basis.buildId &&
    count(approval.generation) > 0 && /^[a-f0-9]{64}$/.test(text(approval.archiveSha256)) &&
    hash(sourceMap) === basis.sourceMapSha256)
  function current() {
    // 读取宿主元数据时也可能同步撤权，取原件前须再核当次票据。
    check(guard.active() && host.signal === guard.signal && host.generation === approval.generation &&
      host.archiveSha256 === approval.archiveSha256 && guard.active())
  }
  const originals = new Map<string, Uint8Array>()
  function select(image: Record<string, unknown>) {
    const entries = list(record(image.resources).entries).map(record)
    const roles = image.fallback === undefined ? ["source"] as const : ["source", "fallback"] as const
    check((approval.fallback === undefined) === (image.fallback === undefined))
    for (const role of roles) {
      const use = record(image[role]), member = approval[role]
      const entry = entries.find(e => e.name === use.name)
      check(entry && member)
      const { name, file, sha256, width, height, directional } = entry
      check(equal(member, { name, file, sha256, width, height, directional }) && member.file.endsWith(".svg"))
    }
    if (approval.fallback) check(approval.source.name !== approval.fallback.name)
    else check(!("fallback" in host))
    for (const role of roles) {
      current()
      const file = approval[role]!.file, bytes = host[role], prior = originals.get(file)
      check(bytes && (!prior || Buffer.compare(prior, bytes) === 0))
      originals.set(file, bytes)
    }
    current()
    return originals
  }
  const input = clientInput(graph, { ...basis, target: web ? "web" : "app" },
    { plan: files.plan, input: files.input, originals: select })
  const image = record(input.body.image)
  return { input, image, originals }
}

function imageFiles(image: Record<string, unknown>, approval: ImageApproval,
  originals: ReadonlyMap<string, Uint8Array>, generated: ReadonlyMap<string, Uint8Array>) {
  const web = approval.target === "browser"
  const fragments = new Map<string, string>()
  function site(kind: string, at: unknown, fragment: string) {
    fragments.set(kind, fragment)
    return { kind, span: location(at) }
  }
  type Site = ReturnType<typeof site>
  const tag = site("image", image.tagSpan, web ? "img" : "image")
  const sizes = ["width", "height"].map(kind => {
    const size = record(image[kind]), value = count(size.value)
    check(value > 0 && value <= 4096)
    return site(kind, size.valueSpan, String(value))
  })
  const decorative = image.decorative !== undefined
  let label: Site
  if (decorative) label = site("decorative", image.decorative, web ? '""' : 'aria-hidden="true"')
  else {
    const alt = record(image.accessibilityLabel), value = text(alt.value)
    check(!value.includes("\0") && (!web || !value.includes("\r")))
    label = site("accessibilityLabel", alt.valueSpan, value)
  }

  const paths = new Map<string, Site[]>()
  const urls: Site[] = []
  // 两端生成次序不同。只有生成文件可以按内容去重。
  const roles = web ? ["fallback", "source"] as const : ["source", "fallback"] as const
  for (const role of roles) {
    const member = approval[role]
    if (!member) continue
    const use = record(image[role]), original = originals.get(member.file)
    const url = "/images/" + member.sha256 + ".svg", path = web ? "public" + url : url.slice(1)
    const bytes = generated.get(path)
    check(bytes && original && Buffer.compare(bytes, original) === 0)
    paths.set(path, [])
    urls.push(site(role, use.span, web ? JSON.stringify(url) : url))
  }
  const sites = [tag, ...sizes, label, ...urls]
  if (web) {
    for (const path of ["app/base.css", "app/layout.jsx", "app/page.jsx"]) paths.set(path, [])
    paths.set(image.fallback ? "app/Picture.jsx" : "app/page.jsx", sites)
  } else {
    for (const path of ["app.js", "app.json", "app.wxss", "pages/home/index.json"]) paths.set(path, [])
    paths.set("pages/home/index.js", decorative ? [] : [label])
    paths.set("pages/home/index.wxml", decorative ? [label, tag, ...urls] : [tag, ...urls])
    paths.set("pages/home/index.wxss", sizes)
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

// 宿主独立核准本端用途和本次归档，按各自用途交付原件。生成映射不能替代批准。
export function imageGenerated(graph: SourceGraph, files: ImageFiles & { generated: ReadonlyMap<string, Uint8Array> },
  current: () => (SourceBasis & { target: Target; signal: AbortSignal; approval: ImageApproval }) | undefined) {
  return bindArtifact(current, (basis, guard, query: GeneratedQuery) => {
    const web = basis.target === "browser"
    check(web || basis.target === "wechat")
    const { image, originals } = imageInput(graph, files, basis, guard, web)
    return matchGenerated(basis, read(files.sourceMap), files.generated,
      imageFiles(image, basis.approval, originals, files.generated), query)
  })
}
