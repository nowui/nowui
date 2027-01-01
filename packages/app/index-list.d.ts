/** 由直属的 IndexSection 按声明顺序组成一个滚动区域。 */
export declare function IndexList(props: Sequence): Element

/** value 在本列表内标识分区，label 用于显示。直属 List 仍按自己的 rowKey 识别行。 */
export declare function IndexSection(props: Single & { value: string, label: string }): Element
