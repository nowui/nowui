type TableColumn<R> = { readonly colKey: NoInfer<RowKey<R>>, readonly title: string }

/** 只读文本列按声明顺序展示。行键和列都由原集合推导。 */
export declare function Table<R extends object>(props: {
  items: readonly R[]
  rowKey: NoInfer<RowKey<R>>
  columns: readonly [TableColumn<R>, ...TableColumn<R>[]]
  children?: never
}): Element
