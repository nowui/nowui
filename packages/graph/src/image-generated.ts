import { isDeepStrictEqual as equal } from "node:util"
import type { ResourceFacts } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, type SourceBasis } from "./artifact.js"
import { count, list, location, record, text } from "./evidence.js"
import { matchGenerated, type GeneratedQuery } from "./generated.js"

type Member = Pick<ResourceFacts["entries"][number], "name" | "sha256" | "width" | "height" | "directional"> & { file: string }
type Target = "browser" | "wechat"
type Approval = { target: Target; generation: number; buildId: string; archiveSha256: string; source: Member; fallback?: Member }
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
  const entries = list(record(image.resources).entries).map(record)
  // 两端生成次序不同。逐一按原成员核准，只有生成文件可以按内容去重。
  const roles = web ? ["fallback", "source"] as const : ["source", "fallback"] as const
  for (const role of roles) {
    const member = approval[role], original = files.host[role]
    if (image[role] === undefined) {
      check(member === undefined && original === undefined)
      continue
    }
    const use = record(image[role]), entry = entries.find(e => e.name === use.name)
    check(entry && member && original)
    const { name, file, sha256, width, height, directional } = entry
    check(equal(member, { name, file, sha256, width, height, directional }) && member.file.endsWith(".svg"))
    const url = "/images/" + member.sha256 + ".svg", path = web ? "public" + url : url.slice(1)
    const bytes = files.generated.get(path)
    check(bytes && Buffer.compare(bytes, original) === 0)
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
export function imageGenerated(graph: SourceGraph, files: Files,
  current: () => (SourceBasis & { target: Target; signal: AbortSignal; approval: Approval }) | undefined) {
  return bindArtifact(current, (basis, signal, query: GeneratedQuery) => {
    const { host, generated, sourceMap } = files
    const { approval } = basis
    const web = basis.target === "browser"
    check((web || basis.target === "wechat") && approval.target === basis.target &&
      host.signal === signal && approval.buildId === basis.buildId &&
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
    const { body } = clientInput(graph, { ...basis, target: web ? "web" : "app" },
      { plan: files.plan, input: files.input, originals })
    return matchGenerated(basis, read(sourceMap), generated, imageFiles(record(body.image), approval, files), query)
  })
}
