import { isDeepStrictEqual as equal } from "node:util"
import type { ResourceFacts } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, type ArtifactCheck, type SourceBasis } from "./artifact.js"
import { count, list, location, record, text } from "./evidence.js"
import { matchGenerated, matchesLabel, type GeneratedQuery } from "./generated.js"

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
}, guard: ArtifactCheck, web: boolean, expectedStack?: boolean) {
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
  function select(image: Record<string, unknown>, stacked: boolean) {
    if (expectedStack !== undefined) check(stacked === expectedStack)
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
    { plan: files.plan, input: files.input, pictureOriginals: select })
  const stack = input.body.stack === undefined ? undefined : record(input.body.stack)
  const image = record((stack ?? input.body).image)
  return { input, image, stack, originals }
}

function positions(web: boolean) {
  const fragments = new Map<string, string>()
  function site(kind: string, at: unknown, fragment: string) {
    fragments.set(kind, fragment)
    return { kind, span: location(at) }
  }
  function verify(kind: string, index: number, fragment: string) {
    const value = fragments.get(kind)
    // 微信正文同时标在脚本原值和视图引用处。脚本只有这一项，引用名由生成器决定。
    if (kind === "text" && !web && index > 0) return
    check(kind === "accessibilityLabel" || kind === "text" ? matchesLabel(fragment, value) : fragment === value)
  }
  function meaning(image: Record<string, unknown>, hidden: string) {
    if (image.decorative !== undefined) return site("decorative", image.decorative, hidden)
    const alt = record(image.accessibilityLabel), value = text(alt.value)
    check(!value.includes("\0") && (!web || !value.includes("\r")))
    return site("accessibilityLabel", alt.valueSpan, value)
  }
  return { site, verify, meaning }
}

function imageFiles(image: Record<string, unknown>, stack: Record<string, unknown> | undefined, approval: ImageApproval,
  originals: ReadonlyMap<string, Uint8Array>, generated: ReadonlyMap<string, Uint8Array>) {
  const web = approval.target === "browser"
  const { site, verify, meaning } = positions(web)
  type Site = ReturnType<typeof site>
  const tag = site("image", image.tagSpan, web ? "img" : "image")
  const sizes = ["width", "height"].map(kind => {
    const size = record(image[kind]), value = count(size.value)
    check(value > 0 && value <= 4096)
    return site(kind, size.valueSpan, String(value))
  })
  const label = meaning(image, web ? '""' : 'aria-hidden="true"')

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
  let sites = [tag, ...sizes, label, ...urls]
  if (web) {
    for (const path of ["app/base.css", "app/layout.jsx", "app/page.jsx"]) paths.set(path, [])
    paths.set(image.fallback ? "app/Picture.jsx" : "app/page.jsx", sites)
  } else {
    for (const path of ["app.js", "app.json", "app.wxss", "pages/home/index.json"]) paths.set(path, [])
    const decorative = image.decorative !== undefined
    paths.set("pages/home/index.js", decorative ? [] : [label])
    paths.set("pages/home/index.wxml", decorative ? [label, tag, ...urls] : [tag, ...urls])
    paths.set("pages/home/index.wxss", sizes)
  }
  if (stack) {
    const layer = site("stack", stack.tagSpan, "stack")
    const caption = record(stack.text), value = text(caption.value)
    check(!value.includes("\0"))
    const content = site("text", caption.valueSpan, value)
    const view = web ? "app/page.jsx" : "pages/home/index.wxml"
    paths.set(view, [layer, ...paths.get(view)!, content])
    if (!web) paths.set("pages/home/index.js", [content])
    sites = [layer, ...sites, content]
  }
  return { sites, files: paths, complete: true, layout: false, verify }
}

// 宿主独立核准本端用途和本次归档，按各自用途交付原件。生成映射不能替代批准。
export function imageGenerated(graph: SourceGraph, files: ImageFiles & { generated: ReadonlyMap<string, Uint8Array> },
  current: () => (SourceBasis & { target: Target; signal: AbortSignal; approval: ImageApproval }) | undefined) {
  return bindArtifact(current, (basis, guard, query: GeneratedQuery) => {
    const web = basis.target === "browser"
    check(web || basis.target === "wechat")
    const { image, stack, originals } = imageInput(graph, files, basis, guard, web)
    return matchGenerated(basis, read(files.sourceMap), files.generated,
      imageFiles(image, stack, basis.approval, originals, files.generated), query)
  }, graph)
}

type BrowserMask = { width: number; height: number }

// 宿主按本次归档、公开分发许可及单色用途独立提供 CSS 布局框。固有尺寸不参与推定。
export function iconGenerated(graph: SourceGraph, files: ImageFiles & {
  generated: ReadonlyMap<string, Uint8Array>
  host: { usage: "browserMask"; frame: BrowserMask }
}, current: () => (SourceBasis & {
  target: "browser"; signal: AbortSignal; approval: Omit<ImageApproval<BrowserMask>, "fallback">
}) | undefined) {
  return bindArtifact(current, (basis, guard, query: GeneratedQuery) => {
    const { approval } = basis, { host, sourceMap, generated } = files
    const { width, height } = approval.target
    check(basis.target === "browser" && approval.buildId === basis.buildId &&
      count(approval.generation) > 0 && /^[a-f0-9]{64}$/.test(text(approval.archiveSha256)) &&
      hash(sourceMap) === basis.sourceMapSha256 && !("fallback" in approval) &&
      equal(approval.target, { width, height }) && [width, height].every(n => count(n) > 0 && n <= 4096))
    const map = read(sourceMap)
    check(map.target === basis.target && map.buildId === basis.buildId)
    function live() {
      check(guard.active() && files.host === host && host.signal === guard.signal &&
        host.generation === approval.generation && host.archiveSha256 === approval.archiveSha256 &&
        host.usage === "browserMask" && equal(host.frame, approval.target) && !("fallback" in host) && guard.active())
    }
    const { source } = approval
    const url = "/images/" + source.sha256 + ".svg", path = "public" + url
    const { body } = clientInput(graph, { ...basis, target: "web" }, {
      plan: files.plan, input: files.input,
      iconOriginals(icon) {
        const { name, file, sha256, width, height, directional } = record(list(record(icon.resources).entries)[0])
        check(equal(source, { name, file, sha256, width, height, directional }) && source.file.endsWith(".svg"))
        live()
        const original = host.source
        live()
        const bytes = generated.get(path)
        check(bytes && Buffer.compare(bytes, original) === 0)
        return new Map([[source.file, original]])
      }
    })
    const icon = record(body.icon), { site, verify, meaning } = positions(true)
    const page = [site("icon", icon.tagSpan, "span"), meaning(icon, 'aria-hidden="true"')]
    const css = [site("source", record(icon.source).span, JSON.stringify(url))]
    const style = generated.get("app/base.css")
    check(style)
    const bytes = Buffer.from(style.buffer, style.byteOffset, style.byteLength)
    const mirror = ".icon:dir(rtl){transform:scaleX(-1)}"
    check(bytes.includes(`.icon{display:block;width:${width}px;height:${height}px}`) &&
      bytes.includes(mirror) === source.directional)
    if (source.directional) {
      const entry = record(list(record(icon.resources).entries)[0])
      css.push(site("directional", entry.directionalSpan, mirror))
    }
    const paths = new Map([[path, []], ["app/layout.jsx", []], ["app/page.jsx", page], ["app/base.css", css]])
    const result = matchGenerated(basis, map, generated,
      { sites: [...page, ...css], files: paths, layout: false, complete: true, verify }, query)
    live()
    return result
  }, graph)
}
