import type { Element as LocalElement } from "./index.js"
export namespace JSX {
  type Element = LocalElement
  type ElementType = (props: never) => Element
  interface IntrinsicAttributes { key?: string | number }
  interface ElementChildrenAttribute { children: unknown }
  interface IntrinsicElements {}
}
