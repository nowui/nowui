import type { DateOnly, TimeOnly } from "@nowui/core"
import type { Element } from "./index.js"

type Picker<T> = {
  value: T
  onChange: (value: T) => void
  accessibilityLabel: string
}

export declare function DatePicker(props: Picker<DateOnly>): Element
export declare function TimePicker(props: Picker<TimeOnly>): Element
