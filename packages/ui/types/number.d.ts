import type { Decimal } from "@nowui/core"
import type { Element } from "./index.js"

/** 独立数值输入。清空交付 null，未完成或非法的原文保留在编辑器中。 */
export declare function InputNumber(props: {
  value: Decimal | null
  onChange: (value: Decimal | null) => void
  accessibilityLabel: string
  disabled?: boolean
  readOnly?: boolean
  defaultValue?: never
  checked?: never
  field?: never
}): Element
