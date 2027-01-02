// 两端独立声明私有成员，防止同形定义互用或成为可补全的业务属性。
declare class LocalElement { private readonly element: void }
declare class Application { private readonly application: void }
declare class PageDefinition { private readonly page: void }
declare class Route<P, R = void> {
  private readonly params: (input: P) => P
  private readonly result: (value: R) => R
}

export type Element = LocalElement
type Lifecycle = () => void | Promise<void>
type Setup<P> = (params: Readonly<P>) => {
  /** 实例首次展示时先调用，不等待异步结束。 */
  onLoad?: Lifecycle
  /** 每个展示期开始时调用一次。 */
  onShow?: Lifecycle
  /** 真正结束展示期时调用。 */
  onHide?: Lifecycle
  /** 正常销毁的最后一次清理。 */
  onDispose?: Lifecycle
  render(): Element
}

/** 仅在页面 setup 或具名组件内按固定顺序调用。函数用于按最新前值纯更新。 */
export declare function useState<T>(
  initial: Extract<T, (...args: never[]) => unknown> extends never ? T : never
): readonly [T, (next: T | ((previous: T) => T)) => void]

type Fields = Readonly<Record<string, "string">>
type NamedFields<F extends Fields> = keyof F extends never ? never : string extends keyof F ? never : F
type ResultFields<F extends Fields> = keyof F extends string ? "" extends keyof F ? never : NamedFields<F> : never
type Params<F extends Fields> = { readonly [K in keyof F]: string }

export declare function application(options: {
  initialRoute: Route<void>
  loginRoute?: Route<void>
  /** 单个 #RRGGBB 品牌色，完整格式由编译器核对。 */
  theme?: `#${string}`
}): Application

export declare function page<const F extends Fields>(options: {
  route: { path: `/${string}`, params: F & NamedFields<F>, result?: never }
  setup: Setup<Params<F>>
}): PageDefinition & { readonly route: Route<Params<F>> }

export declare function page(options: {
  route: { path: `/${string}`, params?: never, result?: never }
  setup: Setup<object>
}): PageDefinition & { readonly route: Route<void> }

export declare function page<const F extends Fields, const R extends Fields>(options: {
  route: { path: `/${string}`, params: F & NamedFields<F>, result: R & ResultFields<R> }
  setup: Setup<Params<F>>
}): PageDefinition & { readonly route: Route<Params<F>, Params<R>> }

export declare function page<const R extends Fields>(options: {
  route: { path: `/${string}`, params?: never, result: R & ResultFields<R> }
  setup: Setup<object>
}): PageDefinition & { readonly route: Route<void, Params<R>> }

export declare function page(options: { route?: never, setup: Setup<object> }): PageDefinition

type RouteOutcome<R> =
  | { readonly outcome: "confirmed", readonly value: R }
  | { readonly outcome: "cancelled" }
  | { readonly outcome: "failed" }

export declare function navigate<P, R = void>(
  route: Route<P, R>, ...args: [P] extends [void] ? [] : [NoInfer<P>]
): [R] extends [void] ? void : Promise<RouteOutcome<R>>

type ResultValues<K extends string> = [K] extends [never] ? never : "" extends K ? never : Readonly<Record<string, string>>

/** 仅从声明了结果的当前目标完成。归属和结果字段由编译器按该页核对。 */
export declare function finishRoute<const K extends string>(value: Readonly<Record<K, string>> & ResultValues<K>): void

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
} & (
  /** 每次语义激活只调用一次，不传平台事件。 */
  | { type?: never, onClick?: () => void }
  /** 所属表单统一提交。编译器核对表单归属和按钮正文。 */
  | { type: "submit", children: string, onClick?: never }
)): Element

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
export declare function Wrap(props: Sequence): Element
export declare function Stack(props: Sequence): Element
export declare function Expanded(props: Single): Element
export declare function ScrollView(props: Single): Element
export declare function Divider(props: { children?: never }): Element

type Initial = Readonly<Record<string, string | boolean>>
type Values<T extends Initial> = {
  readonly [K in keyof T]: T[K] extends string ? string : T[K] extends boolean ? boolean : never
}
type NamedValues<T extends Initial> = keyof T extends never ? never
  : string extends keyof T ? never
  : "" extends keyof T ? never
  : keyof T extends string ? T & Values<T> : never

declare class BoundField<T> { private readonly value: T }
type Draft<T extends Initial> = {
  readonly fields: { readonly [K in keyof T]: BoundField<Values<T>[K]> }
}

/** 每个表单实例拥有一份草稿。提交只交付通过校验的值快照。 */
export declare function Form<const T extends Initial>(props: {
  initialValues: NamedValues<T>
  onSubmit: (values: Values<NoInfer<T>>) => void
  children: (draft: Draft<NoInfer<T>>) => Element
}): Element

/** 编译器核对所属草稿、字段与唯一直接编辑器。 */
export declare function FormItem(props: {
  field: BoundField<string | boolean>
  label: string
  children: Element
}): Element

// JSX 类型无法判断父项。无受控值的分支仅允许编译器核实的 FormItem 子项。
type BoundOnly = { value?: never, checked?: never, onChange?: never, accessibilityLabel?: never }
type Editor = { disabled?: boolean, defaultValue?: never, field?: never }

/** 只读保留阅读和选择。独立输入只交付用户变更，不传平台事件。表单输入沿用 FormItem 的标签。 */
export declare function Input(props: Editor & { readOnly?: boolean } & (
  | BoundOnly
  | { value: string, checked?: never, accessibilityLabel: string, onChange: (value: string) => void }
)): Element

/** 独立开关由 checked 和 onChange 共同控制。表单开关沿用 FormItem 的标签。父级回填不触发变更。 */
export declare function Switch(props: Editor & (BoundOnly | {
  checked: boolean
  value?: never
  accessibilityLabel: string
  onChange: (checked: boolean) => void
})): Element

type Dictionary<R> = R extends unknown
  ? string extends keyof R ? true : number extends keyof R ? true : false
  : never
type RowKey<R> = true extends Dictionary<R> ? never : {
  [K in keyof R & string]-?: K extends "" ? never
    : [R[K]] extends [never] ? never
    : unknown extends R[K] ? never
    : [R[K]] extends [string] ? K : never
}[keyof R & string]

export declare function List<R extends object, Render extends (row: Readonly<NoInfer<R>>) => Element>(props: {
  items: readonly R[]
  rowKey: NoInfer<RowKey<R>>
  children: Render & (Parameters<Render>["length"] extends 1 ? unknown : never)
}): Element

// 选项决定允许的键。值和回调不能扩大候选范围。
type Option = { readonly key: string, readonly label: string }
type Selection<O extends readonly Option[], V> = Editor & { accessibilityLabel: string } & {
  options: O
  checked?: never
  children?: never
  value: NoInfer<V>
  onChange: (value: NoInfer<V>) => void
}
/** 独立受控单选，按键识别选项。 */
export declare function RadioGroup<const O extends readonly Option[]>(
  props: Selection<O, O[number]["key"]>
): Element
/** 独立受控多选，每次交付完整的只读键集。 */
export declare function CheckboxGroup<const O extends readonly Option[]>(
  props: Selection<O, readonly O[number]["key"][]>
): Element

/** 标题、单个正文与底部决定动作。动作由已声明的回调确定，每次显示仅交付一个决定。 */
export declare function Dialog(props: Single & { open: boolean, title: string } & (
  | { onConfirm: () => void, onCancel?: () => void }
  | { onConfirm?: () => void, onCancel: () => void }
)): Element
