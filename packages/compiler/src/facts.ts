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

export interface SourceFacts {
  readonly revision: string
  readonly declarations: readonly Declaration[]
  readonly references: readonly Reference[]
}
