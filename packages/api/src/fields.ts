import type { DateOnly, Decimal, Instant, LocalDateTime, TimeOnly } from "@nowui/core"
import type { Contract } from "./contracts.js"
import { encodeScalar } from "./scalar.js"
import { data, isText } from "./wire.js"

type Bounds = { min?: number, max?: number }
type Options<T> = { nullable?: false, default?: T } | { nullable: true, default?: T | null }
type Nullable<T, O> = O extends { nullable: true } ? T | null : T
type Defaults<O> = O extends { default: unknown } ? true : false

type TextOptions = { maxLength: number } & (
  | (Options<string> & { sensitive?: never })
  | { sensitive: true, nullable?: boolean, default?: never }
)
type SensitiveText<T> = Column<T, "text", false, false, "sensitive"> & {
  readonly rule: { readonly kind: "text", readonly sensitive: true }
}

type Plain =
  | { kind: "primaryKey" | "version" | "createdAt" | "updatedAt" }
  | { kind: "reference", target: () => void }
  | { kind: "text", maxLength: number, sensitive?: true, source?: Column<unknown, "text", boolean> }
  | ({ kind: "integer" } & Bounds)
  | { kind: "boolean" | "int64" | "currency" | "dateOnly" | "timeOnly" | "localDateTime" | "instant" }
  | { kind: "decimal", precision: number, scale: number, currency?: string }
  | { kind: "enum", values: readonly string[] }

export type Scalar = Plain & { nullable?: boolean, default?: unknown }
type Nested = Contract<"request" | "response">
type Branches = Readonly<Record<string, Contract<"request">>>
type Variant<Tag extends string, B extends Branches> = {
  [K in keyof B]: Readonly<Record<Tag, K>> & InstanceType<B[K]>
}[keyof B]

type Element = Nested | Column<unknown, Scalar["kind"]>
type ElementValue<E extends Element> = E extends Nested ? InstanceType<E> : E extends Column<infer T> ? T : never

export type AuthenticationKind = "password" | "verificationCode" | "verificationId"
export type Rule = Scalar
  | { kind: AuthenticationKind }
  | { kind: "array", item: Element, minItems: number, maxItems: number }
  | { kind: "object", item: Nested, nullable?: boolean }
  | { kind: "variant", tag: string, branches: Branches }
  | { kind: "via", reference: Column<string | null, "reference">, target: Column<unknown> }
  | { kind: "masked", source: SensitiveText<string | null>, mask: "phone" }
  | { kind: "collectionVersion", source: Column<string, "reference"> }
  | { kind: "count" }
  | { kind: "sum", source: Numeric, nullable: boolean }
  | { kind: "min" | "max", source: Comparable, nullable: boolean }

type Numeric = Column<number | bigint | Decimal | null, "integer" | "int64" | "decimal">
export type SortKey = string | number | bigint | Decimal | DateOnly | Instant | TimeOnly | LocalDateTime | null
type PlainColumn<T> = Column<T, Scalar["kind"], false, boolean, "plain">
type Comparable = PlainColumn<SortKey>
type Total<T> = T extends number ? bigint : T extends bigint | Decimal ? Decimal : null
type Kind = Rule["kind"]
export type ValueKind = Exclude<Kind, AuthenticationKind | "collectionVersion" | "masked">
type Tighten<K> = { nullable?: false } & (K extends "text" ? { maxLength?: number } :
  K extends "integer" ? Bounds : {})
// 相同的值类型可以来自不同用途。派生字段保留来源，不能靠值是否为空判断方向。
type Origin<K> = K extends "object" | "array" ? "request" | "response" | "plain" :
  K extends "variant" ? "request" : K extends "text" ? "sensitive" | "plain" : "plain"
declare const origin: unique symbol
declare const value: unique symbol

export function isAuthenticationField(kind: Kind): kind is AuthenticationKind {
  return kind === "password" || kind === "verificationCode" || kind === "verificationId"
}

export function isScalar(rule: Rule): rule is Scalar {
  if (isAuthenticationField(rule.kind)) return false
  return !["array", "object", "variant", "via", "masked", "collectionVersion", "sum", "count", "min", "max"].includes(rule.kind)
}

export class Column<T, K extends Kind = Kind, Optional extends boolean = false,
    Default extends boolean = boolean, Source extends Origin<Kind> = Origin<K>> {
  declare readonly [origin]: Source
  declare readonly [value]: T
  readonly rule: Readonly<Rule>
  readonly kind: K
  readonly isOptional: Optional
  readonly hasDefault: Default

  constructor(rule: Rule & { kind: K }, optional: Optional) {
    this.rule = Object.freeze(rule)
    this.kind = rule.kind
    this.isOptional = optional
    this.hasDefault = Object.hasOwn(rule, "default") as Default
    Object.freeze(this)
  }

  optional(this: Column<T, Exclude<K, AuthenticationKind | "collectionVersion" | "masked">, false, Default, Source>) {
    if (isAuthenticationField(this.rule.kind)) throw new TypeError("认证字段不可省略")
    if (this.rule.kind === "collectionVersion") throw new TypeError("集合版本不可省略")
    if (this.rule.kind === "masked") throw new TypeError("脱敏投影不可省略")
    return new Column<T, K, true, Default, Source>(this.#derivedRule() as Rule & { kind: K }, true)
  }

  #derivedRule(): Rule {
    const rule = this.rule
    if (rule.kind !== "text" || !rule.sensitive || rule.source) return rule
    return { ...rule, source: this as Column<T, "text", Optional, Default> }
  }

  with<const Settings extends Tighten<K>>(
    this: Column<T, Exclude<K, AuthenticationKind | "masked">, Optional, Default, Source>, settings: Settings & { sensitive?: never }
  ) {
    const original = this.#derivedRule()
    if (!isScalar(original)) throw new TypeError("只能收紧标量字段")
    for (const key of Object.keys(settings)) {
      if (key === "nullable" || (key === "maxLength" && original.kind === "text")) continue
      if (original.kind === "integer" && (key === "min" || key === "max")) continue
      throw new TypeError("不支持的字段约束")
    }
    const { default: ignored, ...base } = original
    const next: Scalar = { ...base, ...settings }
    if (settings.nullable !== undefined && settings.nullable !== false) throw new TypeError("不能放宽可空性")
    if (base.kind === "text" && next.kind === "text" &&
        (!Number.isSafeInteger(next.maxLength) || next.maxLength < 1 || next.maxLength > base.maxLength)) {
      throw new RangeError("只能收紧文本长度")
    }
    if (base.kind === "integer" && next.kind === "integer") checkBounds(next, base)
    type Result = Settings extends { nullable: false } ? NonNullable<T> : T
    return new Column<Result, K, Optional, false, Source>(next as Rule & { kind: K }, this.isOptional)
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

function checkBounds(bounds: Bounds, base: Bounds = {}) {
  const min = "min" in bounds ? bounds.min : Number.MIN_SAFE_INTEGER
  const max = "max" in bounds ? bounds.max : Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max ||
      min < (base.min ?? Number.MIN_SAFE_INTEGER) || max > (base.max ?? Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("整数范围必须有效且不能扩大")
  }
}

function scalar<T, K extends Scalar["kind"], O>(rule: Scalar & { kind: K }) {
  if ("nullable" in rule && typeof rule.nullable !== "boolean") throw new TypeError("nullable 必须是布尔值")
  if (Object.hasOwn(rule, "default")) encodeScalar(rule, rule.default, "default")
  return new Column<Nullable<T, O>, K, false, Defaults<O>>(rule, false)
}

export const systemFields = Object.freeze({
  version: new Column<bigint, "version">({ kind: "version" }, false),
  createdAt: new Column<Instant, "createdAt">({ kind: "createdAt" }, false),
  updatedAt: new Column<Instant, "updatedAt">({ kind: "updatedAt" }, false)
})
export const maxBatchItems = 100

function extremum<K extends "min" | "max">(kind: K) {
  return <Source extends Comparable, const O extends { nullable?: true } = {}>(source: Source, options?: O) => {
    const rule = source.rule
    if (!isScalar(rule) || rule.kind === "boolean") throw new TypeError("极值需要可比较字段")
    if (rule.kind === "text" && rule.sensitive) throw new TypeError("敏感文本不能用于极值")
    const nullable = Boolean(rule.nullable || options?.nullable)
    return new Column<Nullable<Source[typeof value], O>, K>({ kind, source, nullable }, false)
  }
}

function text<const O extends TextOptions>(options: O & Record<Exclude<keyof O, keyof TextOptions>, never>) {
  if (Object.keys(options).some(key => !["maxLength", "nullable", "default", "sensitive"].includes(key))) {
    throw new TypeError("不支持的文本字段选项")
  }
  if (!Number.isSafeInteger(options.maxLength) || options.maxLength < 1) {
    throw new RangeError("文本长度上限必须是正的安全整数")
  }
  if ("sensitive" in options && (options.sensitive !== true || "default" in options)) {
    throw new TypeError("敏感文本仅支持显式标记且不可设置默认值")
  }
  const field = scalar<string, "text", O>({ ...options, kind: "text" })
  return field as O extends { sensitive: true } ? SensitiveText<Nullable<string, O>> :
    Column<Nullable<string, O>, "text", false, Defaults<O>, "plain">
}

export const Field = Object.freeze({
  password() {
    if (arguments.length) throw new TypeError("口令字段不接受选项")
    return new Column<string, "password", false, false>({ kind: "password" }, false)
  },

  verificationCode() {
    if (arguments.length) throw new TypeError("验证码字段不接受选项")
    return new Column<string, "verificationCode", false, false>({ kind: "verificationCode" }, false)
  },

  primaryKey() {
    return new Column<string, "primaryKey", false, false>({ kind: "primaryKey" }, false)
  },

  // TS 不展开回调返回的模型，允许声明自引用。目标与角色由编译器按符号确认。
  reference<const O extends { nullable?: boolean } = {}>(target: () => void, options?: O) {
    return scalar<string, "reference", O>({ ...options, kind: "reference", target })
  },

  // 保留子表原外键。由编译器核对它指向的父模型和本次读取的集合范围。
  collectionVersion(source: Column<string, "reference">) {
    if (!(source instanceof Column) || source.rule.kind !== "reference" || source.rule.nullable ||
        source.isOptional || typeof source.rule.target !== "function") {
      throw new TypeError("集合版本需要必填非空外键")
    }
    return new Column<bigint, "collectionVersion", false, false>({ kind: "collectionVersion", source }, false)
  },

  text,

  // 只声明投影。来源的模型身份由编译器核对，授权和脱敏由服务端负责。
  masked<T extends string | null>(source: SensitiveText<T>, mask: "phone") {
    if (!(source instanceof Column) || source.isOptional || source.rule.kind !== "text" ||
        source.rule.sensitive !== true || source.rule.source || mask !== "phone") {
      throw new TypeError("脱敏投影需要原敏感文本列和已声明规则")
    }
    return new Column<T, "masked", false, false>({ kind: "masked", source, mask }, false)
  },

  integer<const O extends Options<number> & Bounds = {}>(options?: O) {
    const rule: Scalar = { ...options, kind: "integer" }
    checkBounds(rule)
    return scalar<number, "integer", O>(rule)
  },

  boolean<const O extends Options<boolean> = {}>(options?: O) {
    return scalar<boolean, "boolean", O>({ ...options, kind: "boolean" })
  },

  enum<const V extends readonly [string, ...string[]], const O extends Options<NoInfer<V[number]>> = {}>(
    values: V, options?: O
  ) {
    if (!Array.isArray(values) || !values.length) throw new TypeError("枚举至少需要一个键")
    const keys = new Set<string>()
    for (let i = 0; i < values.length; i++) {
      const key = data(values, String(i), "枚举键")
      if (!isText(key) || !key.length || keys.has(key)) throw new TypeError("枚举键必须是非空合法文本且不能重复")
      keys.add(key)
    }
    return scalar<V[number], "enum", O>({ ...options, kind: "enum", values: Object.freeze([...keys]) })
  },

  int64<const O extends Options<bigint> = {}>(options?: O) {
    return scalar<bigint, "int64", O>({ ...options, kind: "int64" })
  },

  decimal<const O extends Options<Decimal> & { precision: number, scale: number, currency?: string }>(options: O) {
    const { precision, scale } = options
    if (!Number.isInteger(precision) || precision < 1 || precision > 1000 ||
        !Number.isInteger(scale) || scale < 0 || scale > precision) throw new RangeError("小数精度或位数无效")
    return scalar<Decimal, "decimal", O>({ ...options, kind: "decimal" })
  },

  currency() {
    return scalar<string, "currency", {}>({ kind: "currency" })
  },

  dateOnly<const O extends Options<DateOnly> = {}>(options?: O) {
    return scalar<DateOnly, "dateOnly", O>({ ...options, kind: "dateOnly" })
  },

  timeOnly<const O extends Options<TimeOnly> = {}>(options?: O) {
    return scalar<TimeOnly, "timeOnly", O>({ ...options, kind: "timeOnly" })
  },

  localDateTime<const O extends Options<LocalDateTime> = {}>(options?: O) {
    return scalar<LocalDateTime, "localDateTime", O>({ ...options, kind: "localDateTime" })
  },

  instant<const O extends Options<Instant> = {}>(options?: O) {
    return scalar<Instant, "instant", O>({ ...options, kind: "instant" })
  },

  object<Item extends Nested, const O extends { nullable?: boolean } = {}>(item: Item, options?: O) {
    if (item.role !== "request" && item.role !== "response") throw new TypeError("对象需要请求或响应合同")
    return new Column<Nullable<InstanceType<Item>, O>, "object", false, false, Item["role"]>(
      { ...options, kind: "object", item }, false
    )
  },

  array<Item extends Element>(
    item: Item, { minItems = 0, maxItems = maxBatchItems }: { minItems?: number, maxItems?: number } = {}
  ) {
    const allowed = "rule" in item ? isScalar(item.rule) : item.role === "request" || item.role === "response"
    if (!allowed) throw new TypeError("数组项只能是标量或同方向合同")
    if (!Number.isSafeInteger(minItems) || !Number.isSafeInteger(maxItems) ||
        minItems < 0 || minItems > maxItems || maxItems > maxBatchItems) {
      throw new RangeError("数组项数范围超出公共输入合同")
    }
    type Role = Item extends Nested ? Item["role"] : "plain"
    return new Column<readonly ElementValue<Item>[], "array", false, false, Role>(
      { kind: "array", item, minItems, maxItems }, false
    )
  },

  variant<const Tag extends string, B extends Branches>(tag: Tag, branches: B) {
    if (Object.values(branches).some(branch => branch.role !== "request")) throw new TypeError("互斥分支需要请求合同")
    if (!tag || !Object.keys(branches).length || Object.values(branches).some(b => Object.hasOwn(b.fields, tag))) {
      throw new TypeError("互斥分支不能为空，判别字段不能重名")
    }
    return new Column<Variant<Tag, B>, "variant">({ kind: "variant", tag, branches: Object.freeze({ ...branches }) }, false)
  },

  count() {
    return new Column<bigint, "count">({ kind: "count" }, false)
  },

  min: extremum("min"),
  max: extremum("max"),

  sum<Source extends Numeric, const O extends { nullable?: true } = {}>(source: Source, options?: O) {
    const rule = source.rule
    if (rule.kind !== "integer" && rule.kind !== "int64" && rule.kind !== "decimal") {
      throw new TypeError("求和只支持数值字段")
    }
    type Result = Nullable<Total<Source[typeof value]>, O>
    return new Column<Result, "sum">(
      { kind: "sum", source, nullable: Boolean(rule.nullable || options?.nullable) }, false
    )
  },

  via<Key extends string | null, T>(reference: Column<Key, "reference">, target: PlainColumn<T>) {
    if (reference.kind !== "reference" || !isScalar(target.rule) || (target.rule.kind === "text" && target.rule.sensitive)) {
      throw new TypeError("关联投影需要非敏感原列")
    }
    return new Column<T | Extract<Key, null>, "via">({ kind: "via", reference, target }, false)
  }
})
