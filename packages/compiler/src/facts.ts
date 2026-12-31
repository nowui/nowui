// 路径相对项目根目录，使用 / 分隔。位置为 UTF-16 码元偏移，区间为 [start, end)。
export interface SourceSpan {
  readonly file: string
  readonly start: number
  readonly end: number
}

export interface Declaration {
  // 只在本次快照中唯一，不能用作跨版本身份。
  readonly id: string
  readonly name: string
  readonly span: SourceSpan
}

export interface Reference {
  // 指向同一份 SourceFacts 中的 Declaration.id。
  readonly target: string
  readonly span: SourceSpan
}

// version 是同一份源码的覆盖修订，只有原生产方能用 replaces 指明更正。
export interface ReferenceCoverage {
  readonly revision: string
  readonly producer: string
  readonly file: string
  readonly version: number
  readonly replaces?: number
  readonly status: "checked" | "incomplete" | "pending"
  readonly referenceCount: number
}

export interface SourceFacts {
  readonly revision: string
  readonly declarations: readonly Declaration[]
  readonly references: readonly Reference[]
  readonly coverage?: readonly ReferenceCoverage[]
}
