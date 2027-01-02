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
  // 只列本次源码可证的最终输入位置。缺项不证明省略，也不证明请求实际发出。
  readonly assignments?: readonly {
    readonly inputIndex: number
    readonly fieldPath: string
    readonly itemSpan: SourceSpan
    readonly nameSpan: SourceSpan
    readonly valueSpan: SourceSpan
  }[]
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

interface ClientPackage {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly manifest: string
}

export interface ImportSite {
  readonly consumerId: string
  readonly providerId: string
  readonly specifier: string
  readonly target: string
  readonly reexport: boolean
  readonly span: SourceSpan
}

interface AttributeSite {
  readonly span: SourceSpan
  readonly nameSpan: SourceSpan
  readonly valueSpan: SourceSpan
  readonly overriddenBy?: SourceSpan
  readonly uncertain?: true
}

export interface ComponentProperty extends AttributeSite {
  readonly kind: "property"
  readonly name: string
  readonly value: boolean | "dynamic"
}

export interface ComponentSpread {
  readonly kind: "spread"
  readonly span: SourceSpan
  readonly valueSpan: SourceSpan
  readonly dynamic: boolean
  readonly properties?: readonly ComponentProperty[]
}

interface InstanceKey extends AttributeSite {
  // 包括展开和 key 在内的原属性下标。
  readonly index: number
}

export interface ComponentSite {
  readonly span: SourceSpan
  readonly tagSpan: SourceSpan
  readonly name: string
  readonly origin: { readonly kind: "sdk", readonly importSpan: SourceSpan } | {
    readonly kind: "source"
    readonly declaration: SourceSpan
    readonly importSpan?: SourceSpan
    // 标签之外的常量右值依次取原引用。命名空间成员另取接收者与成员各自的引用。
    readonly references?: readonly SourceSpan[]
  }
  readonly attributes: readonly (ComponentProperty | ComponentSpread)[]
  readonly key?: InstanceKey & { readonly previous?: readonly InstanceKey[] }
  readonly children: readonly {
    readonly kind: "text" | "expression" | "element" | "fragment"
    readonly span: SourceSpan
  }[]
}

interface NamedSite {
  readonly name: string
  readonly span: SourceSpan
}

export interface LocalizationFacts {
  // 在 client.revision 下按相对路径排序，对 [路径, 文件文本] 的 JSON 字节依次计算 SHA-256。
  readonly digest: string
  readonly manifest: SourceSpan
  readonly locales: readonly NamedSite[]
  readonly fallback: readonly NamedSite[]
  readonly messages: readonly {
    readonly name: string
    readonly declaration: SourceSpan
    readonly translations: readonly {
      readonly locale: string
      readonly span: SourceSpan
      readonly branches: readonly NamedSite[]
    }[]
  }[]
  readonly calls: readonly (NamedSite & {
    readonly calleeSpan: SourceSpan
    readonly keySpan: SourceSpan
    readonly argumentSpan?: SourceSpan
    readonly countSpan?: SourceSpan
  })[]
}

export interface ResourceFacts {
  readonly digest: string
  readonly declaration: SourceSpan
  readonly entries: readonly (NamedSite & {
    readonly kind: "icon" | "image"
    readonly declaration: SourceSpan
    readonly sha256: string
    // 原目录声明的固有尺寸和方向语义，不代表实际解码、显示或镜像。
    readonly width: number
    readonly height: number
    readonly directional: boolean
    readonly widthSpan: SourceSpan
    readonly heightSpan: SourceSpan
    readonly directionalSpan: SourceSpan
  })[]
  readonly uses: readonly (NamedSite & { readonly attributeSpan: SourceSpan })[]
}

export interface FormSite {
  readonly span: SourceSpan
  readonly initialSpan: SourceSpan
  readonly submitSpan: SourceSpan
  readonly callbackSpan: SourceSpan
  readonly draftSpan: SourceSpan
  readonly submitter?: {
    readonly columnSpan: SourceSpan
    readonly buttonSpan: SourceSpan
    readonly typeSpan: SourceSpan
  }
  readonly fields: readonly {
    readonly name: string
    readonly kind: "text" | "boolean"
    readonly nameSpan: SourceSpan
    readonly valueSpan: SourceSpan
    readonly binding?: {
      readonly itemSpan: SourceSpan
      readonly fieldSpan: SourceSpan
      readonly editor: "Input" | "Switch"
      readonly editorSpan: SourceSpan
    }
  }[]
}

interface CollectionSite {
  readonly span: SourceSpan
  readonly itemsSpan: SourceSpan
  readonly sourceSpan: SourceSpan
  // 从 items 逐跳指向原数组声明或状态首绑定。
  readonly aliases?: readonly { readonly declaration: SourceSpan; readonly initializer: SourceSpan }[]
  readonly rowKey: string
  readonly keySpan: SourceSpan
  // 显式行类型取原字段声明，推导的对象数组保留每项声明。
  readonly declarations: readonly SourceSpan[]
}

export interface ListSite extends CollectionSite {
  readonly callbackSpan: SourceSpan
  readonly rowSpan: SourceSpan
}

export interface IndexListSite {
  readonly span: SourceSpan
  readonly sections: readonly {
    readonly span: SourceSpan
    readonly valueSpan: SourceSpan
    readonly labelSpan: SourceSpan
    // 对应同一修订的 lists 项，行键及参数由该列表核实。
    readonly listSpan: SourceSpan
  }[]
}

export interface TreeSite extends ListSite {
  readonly childrenKey: string
  readonly childrenKeySpan: SourceSpan
  readonly arraySpan: SourceSpan
  // 仅记录本次选中分支的前序位置。根没有父键，显式空数组不表示删除。
  readonly nodes: readonly {
    readonly span: SourceSpan
    readonly keyFieldSpan: SourceSpan
    readonly keySpan: SourceSpan
    readonly childrenFieldSpan: SourceSpan
    readonly childrenSpan: SourceSpan
    readonly parentKeySpan?: SourceSpan
  }[]
}

export interface TableSite extends CollectionSite {
  readonly columnsSpan: SourceSpan
  readonly columns: readonly {
    readonly span: SourceSpan
    readonly colKey: string
    readonly colKeySpan: SourceSpan
    readonly titleSpan: SourceSpan
    readonly declarations: readonly SourceSpan[]
  }[]
}

// 只连接本次直接等待的查询和列表状态写入，不表示已经执行或行键已经核准。
export interface ListUpdateSite {
  readonly querySpan: SourceSpan
  readonly resultSpan: SourceSpan
  readonly receiverSpan: SourceSpan
  readonly memberSpan: SourceSpan
  readonly callSpan: SourceSpan
  readonly setterSpan: SourceSpan
  readonly argumentSpan: SourceSpan
  readonly stateSpan: SourceSpan
}

export interface PageSite {
  readonly declaration: SourceSpan
  readonly span: SourceSpan
  readonly setupSpan: SourceSpan
  // 具名 setup 的本次引用及原声明。多个页面可指向同一函数。
  readonly setupReference?: { readonly span: SourceSpan, readonly declaration: SourceSpan }
  // setup({ id: local }) 的原键引用与局部声明。即使同名也各有原位，简写省略。
  readonly parameterBindings?: readonly { readonly keySpan: SourceSpan, readonly bindingSpan: SourceSpan }[]
  readonly route?: {
    readonly span: SourceSpan
    readonly pathSpan: SourceSpan
    // 参数和结果字段均以 TS 解析后的 name 匹配。只有原标识符含转义时才保留 rawName。
    readonly result?: readonly {
      readonly name: string
      readonly span: SourceSpan
      readonly nameSpan: SourceSpan
      readonly rawName?: string
    }[]
    readonly params: readonly { readonly name: string, readonly span: SourceSpan, readonly rawName?: string }[]
  }
  readonly hooks: readonly {
    readonly name: "onLoad" | "onShow" | "onHide" | "onDispose"
    readonly span: SourceSpan
  }[]
}

export interface NavigationSite {
  // 先列被调函数的本地别名引用，再按实参及展开的顺序列出转交对象的引用。
  readonly references?: readonly SourceSpan[]
  readonly awaitSpan?: SourceSpan
  readonly span: SourceSpan
  readonly routeSpan: SourceSpan
  readonly target: SourceSpan
  readonly source?: SourceSpan
  readonly params: readonly { readonly name: string, readonly span: SourceSpan, readonly valueSpan: SourceSpan }[]
}

export interface StateSite {
  readonly owner: SourceSpan
  readonly span: SourceSpan
  readonly initialSpan: SourceSpan
  readonly bindings: readonly SourceSpan[]
}

export interface RequestSite {
  // 指向同一修订的 consumer.calls。每个可追溯触发点保留一条调用路径，不表示执行次数。
  readonly span: SourceSpan
  readonly origins: readonly {
    readonly kind: "setup" | "render" | "row" | "lifecycle" | "event"
    readonly span: SourceSpan
    // 只有事件末端不足以定位处理器时才附原引用。组件直传依次包含形参使用、标签和别名、
    // 影响赋值的后续具名展开、实参及其转交引用。
    readonly handlerReferences?: readonly SourceSpan[]
    // 每跳保留完整调用。起点不能标识被调符号时另给其引用，只有实际转交的具名回调才给实参来源。
    readonly via: readonly (SourceSpan & {
      readonly calleeSpan?: SourceSpan
      // 被调函数经别名转交时，从本次被调标识符起依次列出各处原引用。
      readonly calleeReferences?: readonly SourceSpan[]
      readonly argumentSpan?: SourceSpan
      // 回调实参经别名转交时，从 argumentSpan 起沿实参自己的绑定取原引用。
      readonly argumentReferences?: readonly SourceSpan[]
    })[]
  }[]
}

export interface CoreParseSite {
  readonly name: "DateOnly" | "TimeOnly" | "LocalDateTime" | "Instant" | "Decimal" | "Int64"
  readonly span: SourceSpan
  readonly receiverSpan: SourceSpan
  readonly methodSpan: SourceSpan
  // 从使用处到 Core 根。改名时 span 指 as 后的名称，originalSpan 指原名。
  readonly via: readonly {
    readonly span: SourceSpan
    readonly originalSpan?: SourceSpan
    readonly moduleSpan?: SourceSpan
    readonly reexport: boolean
  }[]
}

export interface ClientFacts {
  // 只记录能追到本次已核 Core 的具名调用，不证明执行、解析结果或目标内联。
  readonly core?: { readonly digest: string; readonly parses: readonly CoreParseSite[] }
  readonly requests?: readonly RequestSite[]
  readonly states?: readonly StateSite[]
  readonly pages: readonly PageSite[]
  readonly navigations?: readonly NavigationSite[]
  readonly finishes?: readonly {
    readonly references?: readonly SourceSpan[]
    readonly span: SourceSpan
    readonly source: SourceSpan
    readonly fields: NavigationSite["params"]
  }[]
  readonly lists?: readonly ListSite[]
  readonly indexLists?: readonly IndexListSite[]
  readonly tables?: readonly TableSite[]
  readonly trees?: readonly TreeSite[]
  readonly listUpdates?: readonly ListUpdateSite[]
  readonly forms?: readonly FormSite[]
  readonly theme: {
    readonly algorithm: string
    readonly source: string
    readonly brand: string
    readonly digest: string
    /** 省略时由本版 SDK 提供默认色。 */
    readonly span?: SourceSpan
  }
  readonly resources?: ResourceFacts
  readonly localization?: LocalizationFacts
  readonly components: readonly ComponentSite[]
  readonly revision: string
  readonly target: "web" | "app"
  readonly entry: SourceSpan
  readonly routes: readonly {
    readonly name: "initialRoute" | "loginRoute"
    readonly span: SourceSpan
    readonly declaration: SourceSpan
  }[]
  readonly application: ClientPackage
  readonly packages: readonly ClientPackage[]
  readonly imports: readonly ImportSite[]
  readonly sdk: {
    readonly name: "@nowui/web" | "@nowui/app"
    readonly version: string
    // 同一快照内按包内路径排序，依次对 [包名及子路径, 声明文本] 的 JSON 字节计算 SHA-256。
    readonly abi: string
    readonly declaration: string
    readonly references: readonly Pick<ImportSite, "consumerId" | "span" | "reexport">[]
    readonly jsxImportSource: string
    readonly jsxRuntime: string
    readonly jsxDeclaration: string
    readonly jsxFiles: readonly string[]
  }
}

export interface ApiPageSite {
  readonly operationId: string
  readonly operationSpan: SourceSpan
  readonly executeSpan: SourceSpan
  readonly kind: "page" | "cursorPage"
  readonly requestSpan: SourceSpan
  // 具名请求在操作里的实际引用。内联请求只有工厂调用。
  readonly requestReferenceSpan?: SourceSpan
  readonly defaultPageSize?: { readonly value: number; readonly span: SourceSpan }
  readonly maxPageSize?: { readonly value: number; readonly span: SourceSpan }
}

export interface SourceFacts {
  readonly revision: string
  readonly declarations: readonly Declaration[]
  readonly references: readonly Reference[]
  // 工作区内具名导入或转出的类。终点仍查同版 references，缺少整条证据时不推定直引。
  readonly importBindings?: readonly {
    readonly span: SourceSpan
    readonly originalSpan?: SourceSpan
    readonly moduleSpan?: SourceSpan
    readonly reexport: boolean
    readonly viaSpan?: SourceSpan
    readonly uses: readonly { readonly span: SourceSpan; readonly fieldSpan?: SourceSpan }[]
  }[]
  readonly coverage?: readonly ReferenceCoverage[]
  // 缺少消费证据时省略，不能据此断定没有使用。
  readonly consumer?: ConsumerFacts
  // 仅在本次客户端入口及其可达依赖核对通过时提供，不证明运行或交付。
  readonly client?: ClientFacts
  // 仅含本次语义核对通过且已选用的分页根。页长只记录显式提供的值。
  readonly apiPages?: {
    readonly revision: string
    readonly planRevision: string
    readonly pages: readonly ApiPageSite[]
  }
}
