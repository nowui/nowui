import { isDeepStrictEqual as equal } from "node:util"
import type { clientPlan } from "./artifact.js"
import { count, list, location, only, record, text } from "./evidence.js"
import { rightHandSide } from "./locations.js"

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("图片来源与本次选用的资源及组件用途不符")
}

// 资源目录不属于 TS 源文件。只给本次图片或图标实际绑定的目录登记位置。
export function imageSites({ plan, origin, bindings, component, target }: ReturnType<typeof clientPlan>,
  page: Record<string, unknown>, body: Record<string, unknown>, lengths: Map<string, number>) {
  const icon = body.icon !== undefined
  check(!icon || body.image === undefined)
  const stack = body.stack === undefined ? undefined : record(body.stack)
  const image = record(icon ? body.icon : (stack ?? body).image), resources = record(image.resources)
  if (icon) only(image, ["span", "tagSpan", "importSpan", "resourceImportSpan", "source",
    "decorative", "accessibilityLabel", "resources"])
  const catalog = record(resources.catalog), declaration = location(resources.declaration)
  const owner = bindings(location(page.declaration))
  check(!list(body.texts).length && body.button === undefined && body.reference === undefined &&
    body.state === undefined && body.layout === undefined && body.show === undefined && body.showList === undefined &&
    body.list === undefined && page.parameter === undefined && plan.destination === undefined && plan.pushTarget === undefined &&
    owner.some(b => b.kind === "clientRoute" && equal(b.route, origin.initialRoute)) &&
    owner.some(b => b.kind === "clientPage" && equal(b.page.span, page.span) && equal(b.page.setupSpan, page.setupSpan)))
  const parent = component(body, "Page"), display = component(image, icon ? "Icon" : "Image")
  if (stack) {
    only(body, ["span", "tagSpan", "importSpan", "texts", "stack"])
    only(stack, ["span", "tagSpan", "importSpan", "image", "text"])
    const layer = component(stack, "Stack"), caption = record(stack.text), label = component(caption, "Text")
    // 标签间的缩进有自己的位置。只按直属元素原序核对，正文只属于该 Text。
    check(image.decorative !== undefined && [parent, layer, label].every(c => !c.key && !c.attributes.length) &&
      equal(parent.children.filter(c => c.kind !== "text"), [{ kind: "element", span: layer.span }]) &&
      equal(layer.children.filter(c => c.kind !== "text"), [
        { kind: "element", span: display.span }, { kind: "element", span: label.span },
      ]) && equal(label.children, [{ kind: "text", span: caption.valueSpan }]))
  } else {
    const children = parent.children.filter(c => c.kind === "element")
    check(children.length === 1 && equal(children[0]!.span, display.span))
  }
  const imported = location(image.resourceImportSpan)
  const imports = bindings(imported).filter(b => b.kind === "clientImport")
  check(!display.key && !display.children.length &&
    display.span.file === location(page.span).file && imported.file === display.span.file &&
    imports.length === 1 && imports[0]!.site.target === declaration.file && !imports[0]!.site.reexport &&
    declaration.end === lengths.get(declaration.file) && catalog.file === "src/resources/catalog.json" &&
    !lengths.has(catalog.file))
  lengths.set(catalog.file, count(catalog.length))

  // 逐个按属性出现顺序核，不能以相同文件、摘要或显示尺寸代替成员身份。
  const uses = bindings(display.tagSpan).filter(b => b.kind === "clientResourceUse")
  const entries = list(resources.entries)
  const expected = new Set(icon ? ["source"] : ["source", "width", "height"])
  expected.add(image.decorative === undefined ? "accessibilityLabel" : "decorative")
  if (!icon && image.fallback !== undefined) expected.add("fallback")
  check((image.decorative === undefined) !== (image.accessibilityLabel === undefined) && uses.length === entries.length)
  let i = 0
  for (const attr of display.attributes) {
    check(attr.kind === "property" && !attr.uncertain && !attr.overriddenBy && expected.delete(attr.name))
    const raw = image[attr.name]
    if (attr.name === "decorative") {
      check(attr.value === true && equal(attr.span, raw))
      continue
    }
    check(attr.value === "dynamic")
    const item = record(raw)
    if (attr.name !== "source" && attr.name !== "fallback") {
      check(equal(attr.span, item.span) && equal(attr.valueSpan, item.valueSpan))
      if (icon) {
        only(item, ["value", "span", "valueSpan"])
        check(text(item.value).length + 2 <= attr.valueSpan.end - attr.valueSpan.start)
      }
      continue
    }
    const site = uses[i]
    const { file, byteLength, ...resource } = record(entries[i++])
    const { memberSpan, nameSpan, ...use } = item
    const ref = location(memberSpan), member = target(ref)
    check(resource.kind === (icon ? "icon" : "image") && site && site.attribute === attr.name &&
      equal(site.use, use) && equal(attr.nameSpan, nameSpan) &&
      equal(attr.valueSpan, use.span) && equal(attr.span, use.attributeSpan) &&
      site.digest === resources.digest && equal(site.declaration, declaration) && equal(site.resource, resource) &&
      rightHandSide(site.use.span, ref) && member && member.name === use.name && equal(member.span, resource.declaration) &&
      text(file) && count(byteLength) > 0)
    for (const span of [site.resource.span, site.resource.widthSpan, site.resource.heightSpan, site.resource.directionalSpan]) {
      check(bindings(span).some(b => b.kind === "clientResourceUse" && equal(b, site)))
    }
  }
  check(!expected.size && i === uses.length)
}
