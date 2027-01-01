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

export declare function Page(props: { children: Element | readonly Element[] }): Element
export declare function Text(props: { children: string }): Element
export declare function Button(props: {
  children: string
  disabled?: boolean
  onClick?: () => void
}): Element
