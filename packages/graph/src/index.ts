import type { Declaration, SourceFacts, SourceSpan } from "@nowui/compiler"

/** id 查逐次引用，span 查该精确区间的所有绑定。续页沿用原起点和版本。 */
export type SourceRoot = ({ id: string } | { span: SourceSpan }) & { offset?: number }

export interface SourceQuery {
  revision: string
  /** 每次 1 到 32 个起点，每个起点最多返回 32 项。用 nextOffset 续查该起点。 */
  roots: readonly SourceRoot[]
}

export type Binding =
  | { kind: "declaration" | "reference"; declaration: Declaration }
  | { kind: "missing-declaration"; target: string }

export type SourceResult =
  | { kind: "references"; declaration: Declaration; references: readonly SourceSpan[]; nextOffset?: number }
  | { kind: "bindings"; bindings: readonly Binding[]; nextOffset?: number }
  | { kind: "gap"; reason: "revision-mismatch" | "declaration-not-found" | "span-not-found" }

export interface SourceAnswer {
  /** 实际索引版本。只描述已交付的编译事实，空页不能证明全工程无人使用。 */
  revision: string
  coverage: "provided-facts"
  /** 与 roots 一一对应，同一位置的多个角色分别保留。 */
  results: readonly SourceResult[]
}

const maxRoots = 32
const pageSize = 32

interface SymbolEntry {
  declaration: Declaration
  references: SourceSpan[]
}

function spanKey({ file, start, end }: SourceSpan): string {
  if (typeof file !== "string" || !file || !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) || start < 0 || end <= start) {
    throw new RangeError("源码位置须包含文件和有效的左闭右开区间")
  }
  return `${file}:${start}:${end}`
}

// 只保留可交付的字段，避免生产方或读者事后改写同版证据。
function copySpan({ file, start, end }: SourceSpan): SourceSpan {
  return Object.freeze({ file, start, end })
}

function buildIndex(facts: SourceFacts) {
  if (typeof facts.revision !== "string" || !facts.revision.trim()) throw new Error("缺少源码版本")
  if (!Array.isArray(facts.declarations) || !Array.isArray(facts.references)) {
    throw new TypeError("编译事实缺少声明或引用数组")
  }
  const byId = new Map<string, SymbolEntry>()
  const bySpan = new Map<string, Binding[]>()

  function bind(span: SourceSpan, binding: Binding) {
    const key = spanKey(span)
    const bindings = bySpan.get(key)
    Object.freeze(binding)
    if (bindings) bindings.push(binding)
    else bySpan.set(key, [binding])
  }

  for (const { id, name, span } of facts.declarations) {
    if (typeof id !== "string" || !id || byId.has(id)) throw new Error("声明标识缺失或重复")
    if (typeof name !== "string") throw new TypeError("声明名称应为字符串")
    const declaration = Object.freeze({ id, name, span: copySpan(span) })
    byId.set(id, { declaration, references: [] })
    bind(declaration.span, { kind: "declaration", declaration })
  }

  for (const { target, span } of facts.references) {
    if (typeof target !== "string" || !target) throw new Error("缺少引用目标")
    const entry = byId.get(target)
    if (!entry) {
      bind(span, { kind: "missing-declaration", target })
      continue
    }
    const location = copySpan(span)
    entry.references.push(location)
    bind(location, { kind: "reference", declaration: entry.declaration })
  }

  for (const { references } of byId.values()) {
    references.sort((a, b) => {
      if (a.file !== b.file) return a.file < b.file ? -1 : 1
      return a.start - b.start || a.end - b.end
    })
  }
  return { revision: facts.revision, byId, bySpan }
}

function page<T>(items: readonly T[], offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) {
    throw new RangeError("续页位置超出该起点的范围")
  }
  const end = offset + pageSize
  const next = end < items.length ? { nextOffset: end } : {}
  return { items: items.slice(offset, end), next }
}

/**
 * 一个实例只接收同一授权范围的编译事实。查询不会调用编译器。
 * 用本版的声明 id 查引用，用文件和 UTF-16 区间 span 反查绑定。
 *
 * @example
 * const { facts } = await compiler.analyze({ revision })
 * const graph = new SourceGraph(facts)
 * const answer = graph.query({ revision, roots: [{ id }, { span }] })
 * const [references, bindings] = answer.results
 * // 分别检查两项的 kind，gap 表示该起点缺少证据。
 */
export class SourceGraph {
  #index: ReturnType<typeof buildIndex>

  constructor(facts: SourceFacts) {
    this.#index = buildIndex(facts)
  }

  /** 仅在基线仍有效时整体替换。拒绝迟到或重复版本，构建失败保留原索引。 */
  update(expectedRevision: string, facts: SourceFacts): boolean {
    if (this.#index.revision !== expectedRevision || facts.revision === expectedRevision) return false
    this.#index = buildIndex(facts)
    return true
  }

  query({ revision, roots }: SourceQuery): SourceAnswer {
    if (typeof revision !== "string" || !revision.trim()) throw new Error("缺少查询版本")
    if (!Array.isArray(roots) || roots.length === 0 || roots.length > maxRoots) {
      throw new RangeError(`一次查询需要 1 到 ${maxRoots} 个起点`)
    }

    const index = this.#index
    const results = roots.map((root): SourceResult => {
      if (("id" in root) === ("span" in root)) throw new TypeError("每个起点应指定 id 或 span 其中之一")
      if (revision !== index.revision) return { kind: "gap", reason: "revision-mismatch" }
      const offset = root.offset ?? 0
      if ("id" in root) {
        const entry = index.byId.get(root.id)
        if (!entry) return { kind: "gap", reason: "declaration-not-found" }
        const { items, next } = page(entry.references, offset)
        return { kind: "references", declaration: entry.declaration, references: items, ...next }
      }

      const bindings = index.bySpan.get(spanKey(root.span))
      if (!bindings) return { kind: "gap", reason: "span-not-found" }
      const { items, next } = page(bindings, offset)
      return { kind: "bindings", bindings: items, ...next }
    })
    return { revision: index.revision, coverage: "provided-facts", results }
  }
}
