import * as ts from "typescript/ast"
import { ApiError } from "./api/source.js"
import { hasLabel } from "./components.js"
import type { LocalizationFacts, SourceSpan } from "./facts.js"

type Message = string | Readonly<Record<string, string>>
export interface Catalog {
  readonly locales: readonly string[]
  readonly fallback: readonly string[]
  readonly catalogs: ReadonlyMap<string, Readonly<Record<string, Message>>>
}

export const directory = "src/localization/"
export const manifest = directory + "catalog.json"
export const declaration = `${directory}messages.d.ts` as const

function requireAt(ok: unknown, span: SourceSpan, message: string): asserts ok {
  if (!ok) throw new ApiError(span, message, "请核对本应用选定的语言和完整消息目录。")
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// JSON.parse 核语法。按原文再查键，保留被覆盖前的位置及转义后的真实名称。
export function document(file: string, text: string | undefined, label = "消息目录") {
  const root = { file, start: 0, end: typeof text === "string" ? text.length : 0 }
  requireAt(text !== undefined, root, "缺少本应用的消息目录文件")
  if (typeof text !== "string" || !text.isWellFormed()) throw new ApiError(root, label + "需要有效的文本")
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new ApiError(root, label + "需要严格的 JSON 对象")
  }
  if (!record(data)) throw new ApiError(root, label + "必须是对象")
  const positions = new Map<string, SourceSpan>()
  const literals = new Map<string, SourceSpan>()
  const languages = new Map<string, SourceSpan[]>()
  const scanner = ts.createScanner(true, ts.LanguageVariant.Standard, text)
  const path: string[] = []
  let key = ""
  const K = ts.SyntaxKind
  for (let token = scanner.scan(); token !== K.EndOfFile; token = scanner.scan()) {
    if (token === K.OpenBraceToken || token === K.OpenBracketToken) {
      if (path.length >= 2) throw new ApiError({ file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() },
        label + "不支持更深的嵌套")
      path.push(key)
    } else if (token === K.CloseBraceToken || token === K.CloseBracketToken) {
      path.pop()
    } else if (token === K.StringLiteral && scanner.lookAhead(() => scanner.scan() === K.ColonToken)) {
      key = JSON.parse(scanner.getTokenText())
      const id = JSON.stringify([...path, key])
      const span = { file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() }
      const previous = positions.get(id)
      if (previous) throw new ApiError(span, label + "存在重复键", "请删除重复声明。", [
        new ApiError(previous, "首次声明在此处").diagnostic,
      ])
      positions.set(id, span)
    } else if (token === K.NumericLiteral || token === K.TrueKeyword || token === K.FalseKeyword) {
      literals.set(JSON.stringify([...path, key]), { file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() })
    } else if (file === manifest && path.length === 2 && token === K.StringLiteral) {
      const list = languages.get(path[1]!) ?? []
      list.push({ file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() })
      languages.set(path[1]!, list)
    }
  }
  function at(...keys: string[]): SourceSpan {
    return positions.get(JSON.stringify(["", ...keys])) ?? (keys.length ? at(...keys.slice(0, -1)) : root)
  }
  // 仅在确认正数或布尔值后取原字面量。不能用键或外层对象的位置代替。
  function literalAt(...keys: string[]): SourceSpan {
    const value = literals.get(JSON.stringify(["", ...keys]))
    if (!value) throw new ApiError(at(...keys), label + "缺少原值位置")
    return value
  }
  return { data, at, literalAt, languages }
}

function languages(value: unknown, span: SourceSpan): string[] {
  requireAt(Array.isArray(value) && value.length, span, "请显式声明非空语言列表")
  const seen = new Set<string>()
  for (const name of value) {
    let canonical: string | undefined
    if (typeof name === "string") {
      try { canonical = Intl.getCanonicalLocales(name)[0] } catch { /* 非法语言标签 */ }
    }
    requireAt(canonical && canonical === name && !seen.has(name), span, "语言标签须规范且不能重复")
    seen.add(name)
  }
  return [...seen]
}

type Read = (file: string) => Promise<string | undefined>

export async function loadCatalog(read: Read): Promise<Catalog | undefined> {
  return (await readCatalog(read, []))?.catalog
}

export async function readCatalog(read: Read, calls: LocalizationFacts["calls"]) {
  function missing(span: SourceSpan, message: string, name?: string): never {
    const related = calls.filter(call => !name || call.name === name)
      .map(call => new ApiError(call.keySpan, "该消息在这里使用").diagnostic)
    throw new ApiError(span, message, "请补齐本应用所选语言的消息。", related.length ? related : undefined)
  }
  const text = await read(manifest)
  if (text === undefined) {
    if (calls.length) missing({ file: manifest, start: 0, end: 0 }, "缺少本应用的语言目录配置")
    return
  }
  const meta = document(manifest, text)
  for (const key of Object.keys(meta.data)) {
    requireAt(key === "locales" || key === "fallback", meta.at(key), "未知的语言配置")
  }
  const locales = languages(meta.data.locales, meta.at("locales"))
  const fallback = languages(meta.data.fallback, meta.at("fallback"))
  requireAt(fallback.every(name => locales.includes(name)), meta.at("fallback"), "回退语言须属于本次选用范围")
  const catalogs = new Map<string, Record<string, Message>>()
  const types = new Map<string, boolean>()
  const documents = new Map<string, ReturnType<typeof document>>()
  const names = new Set<string>()
  for (const locale of locales) {
    const file = directory + locale + "/messages.json"
    const raw = await read(file)
    if (raw === undefined) missing({ file, start: 0, end: 0 }, "缺少本应用的消息目录文件")
    const doc = document(file, raw)
    documents.set(locale, doc)
    for (const name of Object.keys(doc.data)) {
      requireAt(/^[A-Za-z][A-Za-z0-9]*$/.test(name) && name !== "constructor" && name !== "prototype",
        doc.at(name), "消息键须为字母开头的字母数字标识符，不能使用保留名")
      names.add(name)
    }
  }
  for (const { name } of calls) names.add(name)
  for (const [locale, { data, at }] of documents) {
    requireAt(Intl.PluralRules.supportedLocalesOf(locale).length, meta.at("locales"), "缺少该语言的复数规则")
    const categories = new Set<string>(new Intl.PluralRules(locale).resolvedOptions().pluralCategories)
    requireAt(names.size, at(), "消息目录不能为空")
    const table: Record<string, Message> = Object.create(null)
    for (const name of names) {
      if (!Object.hasOwn(data, name)) missing(at(), "所选语言缺少消息 " + name, name)
      const value = data[name]
      const plural = typeof value !== "string"
      requireAt(!catalogs.size || types.get(name) === plural, at(name), "各语言须声明相同的消息键和参数")
      types.set(name, plural)
      if (typeof value === "string") {
        if (!hasLabel(value)) missing(at(name), "无参译文不能为空", name)
        requireAt(value.isWellFormed() && !/[{}]/.test(value), at(name), "无参译文不能为空或包含占位符")
        table[name] = value
        continue
      }
      requireAt(record(value), at(name), "复数消息须按语言分类声明")
      const branches: Record<string, string> = Object.create(null)
      for (const category of new Set([...categories, ...Object.keys(value)])) {
        const branch = value[category]
        requireAt(categories.has(category), at(name, category), "当前语言不支持此复数分支")
        if (!Object.hasOwn(value, category)) missing(at(name), "缺少复数分支 " + category, name)
        if (typeof branch === "string" && !hasLabel(branch)) missing(at(name, category), "复数译文不能为空", name)
        requireAt(typeof branch === "string" && branch.isWellFormed() && branch.includes("{count}") &&
          !/[{}]/.test(branch.replaceAll("{count}", "")), at(name, category), "复数译文须使用且只能使用 count 参数")
        branches[category] = branch
      }
      table[name] = branches
    }
    catalogs.set(locale, table)
  }
  const catalog: Catalog = { locales, fallback, catalogs }
  function languageSites(key: "locales" | "fallback") {
    return catalog[key].map((name, index) => ({ name, span: meta.languages.get(key)![index]! }))
  }
  function translations(name: string) {
    return locales.map(locale => {
      const { data, at } = documents.get(locale)!
      const value = data[name]
      const branches = record(value) ? Object.keys(value).map(key => ({ name: key, span: at(name, key) })) : []
      return { locale, span: at(name), branches }
    })
  }
  const sites = { manifest: meta.at(), locales: languageSites("locales"), fallback: languageSites("fallback") }
  return { catalog, sites, translations }
}

export function declarations(catalog: Catalog, target: "web" | "app", positions?: Map<string, SourceSpan>) {
  const table = catalog.catalogs.get(catalog.locales[0]!)!
  let text = `import type { Message } from "@nowui/${target}"\nexport declare const messages: {\n`
  for (const [key, value] of Object.entries(table)) {
    const params = typeof value === "string" ? "void" : "Readonly<{ count: number }>"
    text += "  readonly "
    positions?.set(key, { file: declaration, start: text.length, end: text.length + key.length })
    text += `${key}: Message<"${key}", ${params}>\n`
  }
  return text + "}\n"
}
