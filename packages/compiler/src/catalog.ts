import * as ts from "typescript/ast"
import { ApiError } from "./api/source.js"
import type { SourceSpan } from "./facts.js"

type Message = string | Readonly<Record<string, string>>
export interface Catalog {
  readonly locales: readonly string[]
  readonly fallback: readonly string[]
  readonly catalogs: ReadonlyMap<string, Readonly<Record<string, Message>>>
}

export const directory = "src/localization/"
export const manifest = directory + "catalog.json"
export const declaration = directory + "messages.d.ts"

function requireAt(ok: unknown, span: SourceSpan, message: string): asserts ok {
  if (!ok) throw new ApiError(span, message, "请核对本应用选定的语言和完整消息目录。")
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// JSON.parse 核语法。按原文再查键，保留被覆盖前的位置及转义后的真实名称。
function document(file: string, text: string | undefined) {
  const root = { file, start: 0, end: text?.length ?? 0 }
  requireAt(text !== undefined, root, "缺少本应用的消息目录文件")
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new ApiError(root, "消息目录需要严格的 JSON 对象")
  }
  requireAt(record(data), root, "消息目录必须是对象")
  const positions = new Map<string, SourceSpan>()
  const scanner = ts.createScanner(true, ts.LanguageVariant.Standard, text)
  const path: string[] = []
  let key = ""
  const K = ts.SyntaxKind
  for (let token = scanner.scan(); token !== K.EndOfFile; token = scanner.scan()) {
    if (token === K.OpenBraceToken || token === K.OpenBracketToken) {
      requireAt(path.length < 2, { file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() }, "消息目录不支持更深的嵌套")
      path.push(key)
    } else if (token === K.CloseBraceToken || token === K.CloseBracketToken) {
      path.pop()
    } else if (token === K.StringLiteral && scanner.lookAhead(() => scanner.scan() === K.ColonToken)) {
      key = JSON.parse(scanner.getTokenText())
      const id = JSON.stringify([...path, key])
      const span = { file, start: scanner.getTokenStart(), end: scanner.getTokenEnd() }
      const previous = positions.get(id)
      if (previous) throw new ApiError(span, "消息目录存在重复键", "请删除重复声明。", [
        new ApiError(previous, "首次声明在此处").diagnostic,
      ])
      positions.set(id, span)
    }
  }
  function at(...keys: string[]): SourceSpan {
    return positions.get(JSON.stringify(["", ...keys])) ?? (keys.length ? at(...keys.slice(0, -1)) : root)
  }
  return { data, at }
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

export async function loadCatalog(read: (file: string) => Promise<string | undefined>): Promise<Catalog | undefined> {
  const text = await read(manifest)
  if (text === undefined) return
  const meta = document(manifest, text)
  for (const key of Object.keys(meta.data)) {
    requireAt(key === "locales" || key === "fallback", meta.at(key), "未知的语言配置")
  }
  const locales = languages(meta.data.locales, meta.at("locales"))
  const fallback = languages(meta.data.fallback, meta.at("fallback"))
  requireAt(fallback.every(name => locales.includes(name)), meta.at("fallback"), "回退语言须属于本次选用范围")
  const catalogs = new Map<string, Record<string, Message>>()
  const types = new Map<string, boolean>()
  for (const locale of locales) {
    requireAt(Intl.PluralRules.supportedLocalesOf(locale).length, meta.at("locales"), "缺少该语言的复数规则")
    const categories = new Set<string>(new Intl.PluralRules(locale).resolvedOptions().pluralCategories)
    const file = directory + locale + "/messages.json"
    const { data, at } = document(file, await read(file))
    const names = Object.keys(data)
    requireAt(names.length, at(), "消息目录不能为空")
    const table: Record<string, Message> = Object.create(null)
    for (const name of new Set([...types.keys(), ...names])) {
      requireAt(/^[A-Za-z][A-Za-z0-9]*$/.test(name) && name !== "constructor" && name !== "prototype",
        at(name), "消息键须为字母开头的字母数字标识符，不能使用保留名")
      requireAt(Object.hasOwn(data, name), at(), "所选语言缺少消息 " + name)
      const value = data[name]
      const plural = typeof value !== "string"
      requireAt(!catalogs.size || types.get(name) === plural, at(name), "各语言须声明相同的消息键和参数")
      types.set(name, plural)
      if (typeof value === "string") {
        requireAt(value.trim() && value.isWellFormed() && !/[{}]/.test(value), at(name), "无参译文不能为空或包含占位符")
        table[name] = value
        continue
      }
      requireAt(record(value), at(name), "复数消息须按语言分类声明")
      const branches: Record<string, string> = Object.create(null)
      for (const category of new Set([...categories, ...Object.keys(value)])) {
        const branch = value[category]
        requireAt(categories.has(category), at(name, category), "当前语言不支持此复数分支")
        requireAt(Object.hasOwn(value, category), at(name), "缺少复数分支 " + category)
        requireAt(typeof branch === "string" && branch.isWellFormed() && branch.includes("{count}") &&
          !/[{}]/.test(branch.replaceAll("{count}", "")), at(name, category), "复数译文须使用且只能使用 count 参数")
        branches[category] = branch
      }
      table[name] = branches
    }
    catalogs.set(locale, table)
  }
  return { locales, fallback, catalogs }
}

export function declarations(catalog: Catalog, target: "web" | "app") {
  const table = catalog.catalogs.get(catalog.locales[0]!)!
  const fields = Object.entries(table).map(([key, value]) => {
    const params = typeof value === "string" ? "void" : "Readonly<{ count: number }>"
    return `  readonly ${key}: Message<"${key}", ${params}>`
  })
  return `import type { Message } from "@nowui/${target}"\nexport declare const messages: {\n${fields.join("\n")}\n}\n`
}
