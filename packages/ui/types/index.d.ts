// 两端独立声明私有成员，防止同形定义互用或成为可补全的业务属性。
declare class LocalElement { private readonly element: void }
declare class Application { private readonly application: void }
declare class PageDefinition { private readonly page: void }
declare class Route<P> { private readonly params: (input: P) => P }

export type Element = LocalElement
type Setup<P> = (params: Readonly<P>) => {
  onShow?: () => void | Promise<void>
  render(): Element
}

type Fields = Readonly<Record<string, "string">>
type NamedFields<F extends Fields> = keyof F extends never ? never : string extends keyof F ? never : F
type Params<F extends Fields> = { readonly [K in keyof F]: string }

export declare function application(options: {
  initialRoute: Route<void>
  loginRoute?: Route<void>
  /** 单个 #RRGGBB 品牌色，完整格式由编译器核对。 */
  theme?: `#${string}`
}): Application

export declare function page<const F extends Fields>(options: {
  route: { path: `/${string}`, params: F & NamedFields<F> }
  setup: Setup<Params<F>>
}): PageDefinition & { readonly route: Route<Params<F>> }

export declare function page(options: {
  route: { path: `/${string}`, params?: never }
  setup: Setup<object>
}): PageDefinition & { readonly route: Route<void> }

export declare function page(options: { route?: never, setup: Setup<object> }): PageDefinition

export declare function navigate<P>(route: Route<P>, ...args: [P] extends [void] ? [] : [NoInfer<P>]): void

/** 布局子项仅接受本端元素。 */
export declare function Page(props: { children: Element | readonly Element[] }): Element
/** 纯文本正文。 */
export declare function Text(props: { children: string }): Element
declare class ManagedResource<Kind, Name> {
  private readonly kind: Kind
  private readonly name: Name
}
/** 仅表示本端资源引用。来源、变体和目标可用性须另行核验。 */
export type Resource<K extends "icon" | "image", N extends string> = ManagedResource<K, N>
type IconSource = Resource<"icon", string>
type ImageSource = Resource<"image", string>
type Meaning =
  | { decorative: true, accessibilityLabel?: never }
  | { decorative?: never, accessibilityLabel: string }
type ReservedBox =
  | { width: number, height: number, aspectRatio?: never }
  | { aspectRatio: number, width?: never, height?: never }

export declare function Icon(props: Meaning & {
  source: IconSource
  children?: never
}): Element
/** 主图和回退图沿用同一占位。 */
export declare function Image(props: Meaning & ReservedBox & {
  source: ImageSource
  fallback?: ImageSource
  children?: never
}): Element

type ButtonContent =
  | { children: string, icon?: IconSource, accessibilityLabel?: never }
  | { children?: never, icon: IconSource, accessibilityLabel: string }

/** 纯图标动作须单独命名。取消、失焦或实例重绑时清除临时按下态，旧事件不得激活新实例。 */
export declare function Button(props: ButtonContent & {
  /** 默认 false。禁用时阻断激活。 */
  disabled?: boolean
  /** 默认 false。只表示进度，提交准入须由动作独立控制。 */
  loading?: boolean
  /** 每次语义激活只调用一次，不传平台事件。 */
  onClick?: () => void
}): Element

// 键和参数由同一语言目录派生，业务只使用生成的 messages 成员。
type Count = Readonly<{ count: number }>
declare class LocalMessage<K, P> {
  private readonly key: K
  private readonly parameters: P
}
export type Message<K extends string, P extends void | Count> = LocalMessage<K, P>

export declare function t<K extends string>(key: Message<K, void>): string
export declare function t<K extends string, A extends Count>(
  key: Message<K, Count>,
  params: A & Record<Exclude<keyof A, keyof Count>, never>
): string

type Sequence = { children: Element | readonly Element[] }
type Single = { children: Element }
export declare function PageSection(props: Sequence): Element
export declare function Row(props: Sequence): Element
export declare function Column(props: Sequence): Element
export declare function Expanded(props: Single): Element
export declare function ScrollView(props: Single): Element
export declare function Divider(props: { children?: never }): Element

/** 独立文本控件。只读保留阅读和选择，禁用阻断操作。 */
export declare function Input(props: {
  value: string
  readOnly?: boolean
  disabled?: boolean
  /** 仅交付用户变更，不传平台事件。 */
  onChange: (value: string) => void
}): Element

/** 独立布尔开关。父级回填不触发变更。 */
export declare function Switch(props: {
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}): Element
