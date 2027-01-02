import type { Declaration, LocalizationFacts, SourceSpan } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"

type Message = LocalizationFacts["messages"][number]
type Locale = LocalizationFacts["locales"][number]
export type CatalogBinding = { digest: string; manifest: SourceSpan } & (
  | { kind: "clientLocale"; role: "locales" | "fallback"; index: number; locale: Locale }
  | { kind: "clientMessage"; name: string; declaration: SourceSpan }
  | { kind: "clientTranslation"; name: string; declaration: SourceSpan; translation: Message["translations"][number] }
  | { kind: "clientMessageCall"; declaration: SourceSpan; call: LocalizationFacts["calls"][number] }
)

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("消息位置与所选目录、声明或实际调用不符")
}

// 只索引同版目录的技术位置。语言选择、复数命中和窗口实际显示须另有证据。
export function catalogSites(catalog: LocalizationFacts, selected: ReadonlySet<string>,
  resolve: (span: SourceSpan) => Declaration | undefined, uses: (id: string) => readonly SourceSpan[],
  uniqueReference: (span: SourceSpan) => boolean, link: (key: string, binding: CatalogBinding) => void) {
  const { digest } = catalog
  check(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest))
  const directory = "src/localization/"
  const seen = new Set<string>()
  function at({ file, start, end }: SourceSpan, expected: string) {
    const key = spanKey({ file, start, end })
    check(file === expected && !seen.has(key))
    seen.add(key)
    return Object.freeze({ file, start, end })
  }
  const manifest = at(catalog.manifest, directory + "catalog.json")
  check(manifest.start === 0)
  const locales = new Map<string, SourceSpan>()
  for (const role of ["locales", "fallback"] as const) {
    const names = new Set<string>()
    check(catalog[role].length)
    let end = manifest.start
    for (const [index, raw] of catalog[role].entries()) {
      const { name } = raw
      const span = at(raw.span, manifest.file)
      check(typeof name === "string" && /^[A-Za-z0-9-]+$/.test(name) && !names.has(name) &&
        span.start > end && span.end < manifest.end)
      end = span.end
      names.add(name)
      if (role === "locales") locales.set(name, span)
      else check(locales.has(name))
      const binding = Object.freeze({ digest, manifest, kind: "clientLocale" as const, role, index,
        locale: Object.freeze({ name, span }) })
      link(spanKey(span), binding)
      link(spanKey(manifest), binding)
    }
  }
  const file = directory + "messages.d.ts"
  const categoriesByLocale = new Map<string, readonly string[]>()
  const messages = new Map<string, { declaration: SourceSpan; plural: boolean; references: Map<string, SourceSpan> }>()
  check(catalog.messages.length)
  for (const message of catalog.messages) {
    const { name, translations } = message
    const declaration = at(message.declaration, file)
    const symbol = resolve(declaration)
    check(typeof name === "string" && /^[A-Za-z][A-Za-z0-9]*$/.test(name) && !messages.has(name) &&
      name !== "constructor" && name !== "prototype" && (!selected.has(file) || symbol?.name === name) && translations.length === locales.size)
    const references = new Map<string, SourceSpan>()
    if (symbol) for (const ref of uses(symbol.id)) references.set(ref.file + ":" + ref.end, ref)
    const plural = !!translations[0]!.branches.length
    messages.set(name, { declaration, plural, references })
    const binding = Object.freeze({ digest, manifest, kind: "clientMessage" as const, name, declaration })
    link(spanKey(manifest), binding)
    link(spanKey(declaration), binding)
    for (const [i, item] of translations.entries()) {
      const { locale } = item
      check(locale === catalog.locales[i]!.name && !!item.branches.length === plural)
      const span = at(item.span, directory + locale + "/messages.json")
      const categories = new Set<string>()
      const branches = Object.freeze(item.branches.map(branch => {
        const { name } = branch
        check(!categories.has(name))
        categories.add(name)
        return Object.freeze({ name, span: at(branch.span, span.file) })
      }))
      if (plural) {
        const required = categoriesByLocale.get(locale) ?? new Intl.PluralRules(locale).resolvedOptions().pluralCategories
        categoriesByLocale.set(locale, required)
        check(categories.size === required.length && required.every(name => categories.has(name)))
      }
      const translation = Object.freeze({ locale, span, branches })
      const usage = Object.freeze({ digest, manifest, kind: "clientTranslation" as const, name, declaration, translation })
      for (const position of [declaration, locales.get(locale)!, span, ...branches.map(b => b.span)]) {
        link(spanKey(position), usage)
      }
    }
  }
  for (const item of catalog.calls) {
    const { name, span: raw } = item
    const message = messages.get(name)
    check(message && selected.has(file) && selected.has(raw.file))
    const { declaration, references, plural } = message
    const span = at(raw, raw.file)
    const calleeSpan = at(item.calleeSpan, span.file)
    const keySpan = at(item.keySpan, span.file)
    const ref = references.get(keySpan.file + ":" + keySpan.end)
    check(ref && keySpan.start < ref.start && span.start === calleeSpan.start &&
      ordered(calleeSpan, keySpan) && keySpan.end < span.end)
    const argumentSpan = item.argumentSpan === undefined ? undefined : at(item.argumentSpan, span.file)
    const countSpan = item.countSpan === undefined ? undefined : at(item.countSpan, span.file)
    check(plural === !!argumentSpan && plural === !!countSpan)
    if (argumentSpan && countSpan) check(ordered(keySpan, argumentSpan) && argumentSpan.end < span.end &&
      argumentSpan.start < countSpan.start && countSpan.end < argumentSpan.end)
    // 声明的反向引用只证明它是目标之一。同一键位置有多个目标时，保留其他调用。
    if (!uniqueReference(ref)) continue
    const call = Object.freeze({ name, span, calleeSpan, keySpan, ...(argumentSpan && countSpan && { argumentSpan, countSpan }) })
    const usage = Object.freeze({ digest, manifest, kind: "clientMessageCall" as const, declaration, call })
    for (const position of [span, calleeSpan, keySpan, ref, declaration, argumentSpan, countSpan]) {
      if (position) link(spanKey(position), usage)
    }
  }
}
