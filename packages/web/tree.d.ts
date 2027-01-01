type ChildrenKey<R> = {
  [K in keyof R & string]-?: K extends "" ? never
    : [R[K]] extends [never] ? never
    : [R[K]] extends [readonly R[]] ? unknown extends R[K][number] ? never : K
    : never
}[keyof R & string]

/** 行键与子数组字段由同一集合推导，各层共用同一行类型。 */
export declare function Tree<R extends object, Render extends (row: Readonly<NoInfer<R>>) => Element>(props: {
  items: readonly R[]
  rowKey: NoInfer<RowKey<R>>
  childrenKey: NoInfer<ChildrenKey<R>>
  accessibilityLabel: string
  children: Render & (Parameters<Render>["length"] extends 1 ? unknown : never)
}): Element
