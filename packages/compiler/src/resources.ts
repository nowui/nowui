import { createHash } from "node:crypto"
import { constants, lstat, open, realpath } from "node:fs/promises"
import { resolve } from "node:path"
import * as ts from "typescript/ast"
import type { Project, Symbol as Binding } from "typescript/async"
import { checkLiteralLabel, checkSpread } from "./components.js"
import { ApiError, check, location } from "./api/source.js"
import { document } from "./catalog.js"
import type { ComponentSite, ResourceFacts, SourceSpan } from "./facts.js"
import type { CatalogEdits } from "./localization.js"
import { original } from "./pages.js"
import { properties, unwrap } from "./literals.js"

const directory = "src/resources/"
export const catalog = directory + "catalog.json"
export const index = `${directory}index.d.ts` as const
const maxBytes = 16 * 1024 * 1024

export function resourceFile(file: string) {
  return file === catalog || file === index
}

function span(file: string, end = 0) {
  return { file, start: 0, end }
}

// 只开固定目录内的普通文件。限量读取，文件变长也不继续分配。
async function bytes(root: string, file: string, at: SourceSpan) {
  try {
    const path = resolve(root, file)
    if (await realpath(resolve(root, directory)) !== resolve(root, directory) || !(await lstat(path)).isFile()) {
      throw new Error()
    }
    await using handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw new Error()
    const data = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Error()
    return data.subarray(0, offset)
  } catch {
    throw new ApiError(at, "资源须为应用资源目录内非空且不超过 16 MiB 的普通文件")
  }
}

async function text(root: string, file: string, edits?: CatalogEdits) {
  if (edits?.has(file)) {
    const value = edits.get(file)
    if (value?.isWellFormed() && Buffer.byteLength(value) <= maxBytes) return value
    throw new ApiError(span(file), "缺少有效的资源目录文件或超过读取上限")
  }
  const data = await bytes(root, file, span(file))
  try {
    return new TextDecoder("utf8", { fatal: true }).decode(data)
  } catch {
    throw new ApiError(span(file), "资源目录声明须为 UTF-8")
  }
}

type Kind = "image" | "icon"
type Entry = ResourceFacts["entries"][number]
type Use = { kind: Kind, node: ts.Node, attributeSpan: SourceSpan }

export function resourceDirectory(raw: string, target: "web" | "app") {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > maxBytes) {
    throw new ApiError(span(catalog), "资源清单须为不超过 16 MiB 的文本")
  }
  const { data, at, literalAt } = document(catalog, raw, "资源目录")
  const entries = new Map<string, { entry: Entry, file: string }>()
  let expected = `import type { Resource } from "@nowui/${target}"\nexport declare const resources: {\n`
  const size = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0
  const fields = []
  for (const name of Object.keys(data)) {
    const item = data[name]
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name) || !item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(at(name), "请声明具名资源")
    }
    for (const key of Object.keys(item)) {
      if (!["kind", "file", "sha256", "width", "height", "directional"].includes(key)) {
        throw new ApiError(at(name, key), "未知的资源属性")
      }
    }
    const { kind, file, sha256, width, height, directional } = item as Record<string, unknown>
    if (kind !== "icon" && kind !== "image") throw new ApiError(at(name, "kind"), "资源种类无效")
    if (typeof file !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(file) || file === "catalog.json") {
      throw new ApiError(at(name, "file"), "请直接引用本应用资源目录内的文件")
    }
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw new ApiError(at(name, "sha256"), "资源摘要无效")
    if (!size(width) || !size(height) || typeof directional !== "boolean") {
      throw new ApiError(at(name), "请核对资源原始尺寸与方向标记")
    }
    fields.push({ name, kind, file, sha256, width, height, directional } as const)
  }
  // 与原件索引的种类目录、成员名顺序一致，不依赖 JSON 属性顺序。
  fields.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "icon" ? -1 : 1
    return a.name < b.name ? -1 : 1
  })
  for (const { name, kind, file, sha256, width, height, directional } of fields) {
    expected += "  readonly "
    const declaration = { file: index, start: expected.length, end: expected.length + name.length }
    expected += `${name}: Resource<"${kind}", "${name}">\n`
    const entry = {
      name, kind, sha256, span: at(name), declaration, width, height, directional,
      widthSpan: literalAt(name, "width"), heightSpan: literalAt(name, "height"),
      directionalSpan: literalAt(name, "directional"),
    }
    entries.set(name, { entry, file: directory + file })
  }
  return { entries, expected: expected + "}\n" }
}

async function checkSize(project: Project, value: ts.Node) {
  const unary = ts.isPrefixUnaryExpression(value)
  const number = unary ? value.operand : value
  if (ts.isIdentifier(number) && (number.text === "NaN" || number.text === "Infinity")) {
    const declaration = await original(project, number)
    check(declaration && !declaration.getSourceFile().isDeclarationFile, number, "图像占位尺寸或比例须为有限正数")
  }
  if (!ts.isNumericLiteral(number)) return
  const n = Number(number.text)
  check(Number.isFinite(n) && n > 0 && (!unary || value.operator === ts.SyntaxKind.PlusToken),
    value, "图像占位尺寸或比例须为有限正数")
}

type Values = ReadonlyMap<ComponentSite["attributes"][number], ts.Node>
type References = ReadonlyMap<Binding, readonly ts.Node[]>

function checkOptions(array: ts.Expression) {
  if (!ts.isArrayLiteralExpression(array)) return
  const names = new Set(["key", "label"])
  const keys = new Map<string, SourceSpan>()
  for (const item of array.elements) {
    const fields = properties(item, unwrap, names)
    const label = fields.get("label")
    if (label) checkLiteralLabel(label.value, "选项名称须为有效的非空白文字")
    const field = fields.get("key")
    const key = field && unwrap(field.value)
    if (!key || !ts.isStringLiteralLikeNode(key)) continue
    check(key.text.length, key, "选项键不能为空串")
    const prior = keys.get(key.text)
    if (prior) throw new ApiError(location(key), "选项键重复", "请为同组的每个选项指定不同的 key",
      [new ApiError(prior, "首次声明于此").diagnostic])
    keys.set(key.text, location(key))
  }
}

// 输入控件、FormItem 和 Tree 没有资源槽。
const resourceSlots = new Map<string, string[]>([
  ["Icon", ["source"]], ["Image", ["source", "fallback"]], ["Button", ["icon"]],
  ["Input", []], ["InputNumber", []], ["Switch", []], ["FormItem", []], ["Tree", []],
  ["RadioGroup", []], ["CheckboxGroup", []],
])

async function displayUses(project: Project, components: readonly ComponentSite[], values: Values, references: References) {
  const uses: Use[] = []
  const optionRefs = new Set<ts.Identifier>()
  for (const component of components) {
    const { name, origin } = component
    const slots = origin.kind === "sdk" && resourceSlots.get(name)
    if (!slots) continue
    const label = name === "FormItem" ? "label" : "accessibilityLabel"
    if (name === "Tree" && !component.attributes.some(a => a.kind === "property" && a.name === label)) {
      throw new ApiError(component.tagSpan, "Tree 须为整棵树声明 accessibilityLabel")
    }
    const group = name === "RadioGroup" || name === "CheckboxGroup"
    let missingGroupLabel = group
    for (const attr of component.attributes) {
      if (attr.kind === "spread" && attr.dynamic) {
        // 动态展开的必需属性由本端声明约束，编写时不能断定名称缺失。
        missingGroupLabel = false
        if (slots.length) await checkSpread(project, values.get(attr)!, slots, "无法核实动态展开中的资源来源")
      }
      for (const field of attr.kind === "spread" ? attr.properties ?? [] : [attr]) {
        let value = values.get(field)!
        while (ts.isParenthesizedExpression(value)) value = value.expression
        if (slots.includes(field.name)) {
          check(!field.uncertain, value, "后续动态展开可能覆盖资源，请在展开后明确指定")
          uses.push({ node: value, kind: name === "Image" ? "image" : "icon", attributeSpan: field.span })
        }
        if (field.overriddenBy || field.uncertain) continue
        if (field.name === label) missingGroupLabel = false
        if (field.name === label || name === "Button" && field.name === "children") checkLiteralLabel(value)
        if (group && field.name === "options") {
          if (ts.isShorthandPropertyAssignment(value)) value = value.name
          if (ts.isExpression(value)) {
            const input = unwrap(value)
            if (ts.isIdentifier(input)) optionRefs.add(input)
            else checkOptions(input)
          }
        }
        if (name === "Image" && ["width", "height", "aspectRatio"].includes(field.name)) await checkSize(project, value)
      }
    }
    if (missingGroupLabel) throw new ApiError(component.tagSpan, name + " 须声明 accessibilityLabel")
  }
  // 同一数组可供多组共用。只有全部引用都是已证生效的 options，才沿本地 const 取原数组。
  if (optionRefs.size) for (const [symbol, refs] of references) {
    if (!refs.every(ref => ts.isIdentifier(ref) && optionRefs.has(ref))) continue
    const decl = await symbol.valueDeclaration?.resolve()
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isVariableDeclarationList(decl.parent) &&
      decl.parent.flags & ts.NodeFlags.Const && ts.isVariableStatement(decl.parent.parent) &&
      !decl.parent.parent.modifiers) checkOptions(unwrap(decl.initializer))
  }
  return uses
}

export async function checkResources(project: Project, root: string, target: "web" | "app",
  components: readonly ComponentSite[], values: Values, references: References, edits?: CatalogEdits) {
  const sites = await displayUses(project, components, values, references)
  if (!sites.length) return
  const source = await project.program.getSourceFile(resolve(root, index))
  check(source, sites[0]!.node, "资源须来自本应用的派生声明")
  const raw = await text(root, catalog, edits)
  const { entries, expected } = resourceDirectory(raw, target)
  const declaration = span(index, source.text.length)
  if (source.text !== expected || await text(root, index, edits) !== expected) {
    throw new ApiError(declaration, "资源声明与本端目录不一致")
  }
  const selected = new Map<string, Entry>()
  const uses = []
  for (const { node, kind, attributeSpan } of sites) {
    check(ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.expression) &&
      ts.isIdentifier(node.name), node, "请直接引用本应用的资源成员")
    const owner = await original(project, node.expression)
    const field = await original(project, node.name)
    const item = entries.get(node.name.text)
    check(owner && ts.isVariableDeclaration(owner) && owner.getSourceFile() === source &&
      field?.getSourceFile() === source && item?.entry.kind === kind, node, "资源成员须来自本端原声明且与使用位置的种类一致")
    selected.set(item.entry.name, item.entry)
    uses.push({ name: item.entry.name, span: location(node), attributeSpan })
  }
  const originals = new Map<string, { file: string, byteLength: number }>()
  async function verifyFiles() {
    for (const entry of selected.values()) {
      const file = entries.get(entry.name)!.file
      const data = await bytes(root, file, entry.span)
      if (createHash("sha256").update(data).digest("hex") !== entry.sha256) {
        throw new ApiError(entry.span, "资源原件与声明摘要不一致")
      }
      originals.set(entry.name, { file, byteLength: data.length })
    }
  }
  await verifyFiles()
  const digest = createHash("sha256").update(JSON.stringify([raw, expected])).digest("hex")
  const resources: ResourceFacts = { digest, declaration, entries: [...selected.values()], uses }
  async function verify() {
    try {
      if (await text(root, catalog, edits) !== raw || await text(root, index, edits) !== expected) {
        return new ApiError(declaration, "检查期间资源目录已变化").diagnostic
      }
      await verifyFiles()
    } catch (error) {
      if (error instanceof ApiError) return error.diagnostic
      throw error
    }
  }
  // 仅正式降级时借用本次目录与已核原件。编辑事实不复制清单或图像内容。
  function imageInput(): ImageInput {
    return {
      resources, originals,
      source: { catalog: raw, declaration: expected },
      catalog: { file: catalog, sha256: createHash("sha256").update(raw).digest("hex"), length: raw.length },
    }
  }
  return { resources, verify, imageInput }
}

export interface ImageInput {
  readonly resources: ResourceFacts
  readonly originals: ReadonlyMap<string, { file: string, byteLength: number }>
  readonly source: { catalog: string, declaration: string }
  readonly catalog: { file: string, sha256: string, length: number }
}
