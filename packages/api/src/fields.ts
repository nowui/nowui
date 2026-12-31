import type { Contract } from "./contracts.js"

type Rule =
  | { kind: "primaryKey" }
  | { kind: "version" }
  | { kind: "reference", target: () => Contract<"model"> }
  | { kind: "text", maxLength: number, nullable?: boolean, default?: null }
  | { kind: "integer", min?: number }
  | { kind: "boolean", default?: boolean }
  | { kind: "array", item: Contract<"request">, minItems: number, maxItems: number }
  | { kind: "via", reference: Column<string, "reference">, target: Column<unknown> }

type Kind = Rule["kind"]
declare const value: unique symbol

export class Column<T, K extends Kind = Kind, Optional extends boolean = false> {
  declare readonly [value]: T
  readonly rule: Readonly<Rule & { kind: K }>
  readonly isOptional: Optional

  constructor(rule: Readonly<Rule & { kind: K }>, optional: Optional) {
    this.rule = Object.freeze(rule)
    this.isOptional = optional
    Object.freeze(this)
  }

  optional(this: Column<T, K, false>): Column<T, K, true> {
    return new Column<T, K, true>(this.rule, true)
  }
}

export type Fields = Readonly<Record<string, Column<unknown, Kind, boolean>>>
type OptionalKeys<F extends Fields> = {
  [K in keyof F]: F[K]["isOptional"] extends true ? K : never
}[keyof F]

export type Values<F extends Fields> = {
  readonly [K in Exclude<keyof F, OptionalKeys<F>>]: F[K][typeof value]
} & {
  readonly [K in OptionalKeys<F>]?: F[K][typeof value]
}

export const version = new Column<bigint, "version">({ kind: "version" }, false)
export const maxBatchItems = 100

export const Field = Object.freeze({
  primaryKey() {
    return new Column<string, "primaryKey">({ kind: "primaryKey" }, false)
  },

  reference(target: () => Contract<"model">) {
    return new Column<string, "reference">({ kind: "reference", target }, false)
  },

  text<N extends boolean = false>(options: {
    maxLength: number
    nullable?: N
    default?: N extends true ? null : never
  }) {
    if (!Number.isSafeInteger(options.maxLength) || options.maxLength < 1) {
      throw new RangeError("文本长度上限必须是正的安全整数")
    }
    type Text = N extends true ? string | null : string
    return new Column<Text, "text">({ ...options, kind: "text" }, false)
  },

  integer(options: { min?: number } = {}) {
    if (options.min !== undefined && !Number.isSafeInteger(options.min)) {
      throw new RangeError("整数下限必须是安全整数")
    }
    return new Column<number, "integer">({ ...options, kind: "integer" }, false)
  },

  boolean(options: { default?: boolean } = {}) {
    return new Column<boolean, "boolean">({ ...options, kind: "boolean" }, false)
  },

  array<Item extends Contract<"request">>(
    item: Item, { minItems = 0, maxItems = maxBatchItems }: { minItems?: number, maxItems?: number } = {}
  ) {
    if (!Number.isSafeInteger(minItems) || !Number.isSafeInteger(maxItems) ||
        minItems < 0 || minItems > maxItems || maxItems > maxBatchItems) {
      throw new RangeError("数组项数范围超出公共输入合同")
    }
    return new Column<readonly InstanceType<Item>[], "array">(
      { kind: "array", item, minItems, maxItems }, false
    )
  },

  via<T>(reference: Column<string, "reference">, target: Column<T>) {
    return new Column<T, "via">({ kind: "via", reference, target }, false)
  }
})
