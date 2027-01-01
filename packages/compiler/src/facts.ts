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

// 只记录本次消费源码中的直接调用。name 是原导出名，各位置保留本地写法。
export interface ConsumerCall {
  readonly operationId: string
  readonly name: string
  readonly span: SourceSpan
  readonly requestSpan: SourceSpan
  readonly operationSpan: SourceSpan
  readonly inputSpan: SourceSpan
}

export interface ConsumerFacts {
  readonly revision: string
  // 覆盖仅限当前入口加载的源码，不能证明调用已执行。
  readonly status: "checked" | "incomplete"
  readonly installation: {
    readonly consumerProjectId: string
    // 对实际解析的 index.d.ts 和同目录 api-map.json 原始字节计算 SHA-256，小写十六进制。
    readonly declarationSha256: string
    readonly mapSha256: string
    // 仅本包其余交付件，按文件名升序。package.json 按 JSON 紧凑序列化保留键序，其余按原字节。
    readonly files?: readonly { readonly name: string; readonly sha256: string }[]
  } | null
  readonly calls: readonly ConsumerCall[]
}

export interface SourceFacts {
  readonly revision: string
  readonly declarations: readonly Declaration[]
  readonly references: readonly Reference[]
  readonly coverage?: readonly ReferenceCoverage[]
  // 缺少消费证据时省略，不能据此断定没有使用。
  readonly consumer?: ConsumerFacts
}
