import type { SourceSpan } from "@nowui/compiler"
import { count, location, record, text } from "./evidence.js"
import type { ApiUse, FieldOrigin } from "./operation.js"

export interface DecimalSpec {
  precision: number
  scale: number
  currency?: { fieldId: string; span: SourceSpan }
}

export interface CurrencyBinding {
  amount: FieldOrigin
  currency: FieldOrigin
  span: SourceSpan
}

export interface CurrencyUpdate {
  binding: CurrencyBinding
  amountWrite?: ApiUse
  currencyWrite?: ApiUse
}

// 这里的整数只表示位数。Graph 不解析、换算或采集金额。
export function decimalSpec(raw: unknown, declaration: SourceSpan): DecimalSpec {
  const data = record(raw)
  const precision = count(data.precision)
  const scale = count(data.scale)
  if (precision < 1 || precision > 1000 || scale > precision) throw new Error("小数总位数或小数位数无效")
  if (data.currency === undefined) return { precision, scale }
  const currency = record(data.currency)
  const span = location(currency.span)
  if (span.file !== declaration.file || span.start < declaration.start || span.end > declaration.end) {
    throw new Error("币种引用的位置不在金额字段声明内")
  }
  return { precision, scale, currency: { fieldId: text(currency.fieldId), span } }
}

/** 先收齐同一模型的字段，币种可以在金额之后声明。 */
export function currencyBindings(fields: ReadonlyMap<string, FieldOrigin>) {
  const bindings: CurrencyBinding[] = []
  for (const field of fields.values()) {
    if (field.kind === "currency" && (field.nullable || "createDefault" in field)) {
      throw new Error("币种字段必须非空且不得设置默认值")
    }
    const ref = field.decimal?.currency
    if (!ref) continue
    const currency = fields.get(ref.fieldId)
    if (currency?.kind !== "currency") throw new Error("金额须绑定本模型的币种字段")
    bindings.push({ amount: field, currency, span: ref.span })
  }
  return bindings
}

/** 只改金额仍依赖原币种。币种可能变化时，要能找到同一模型中没有列入 set 的共用金额。 */
export function currencyUpdates(bindings: readonly CurrencyBinding[], uses: readonly ApiUse[]) {
  const writes = new Map<string, ApiUse>()
  for (const use of uses) {
    if (use.role !== "write") {
      if (use.field.kind === "decimal" || use.field.kind === "currency") throw new Error("小数和币种不能用作行键或版本")
      continue
    }
    if (writes.has(use.field.id)) throw new Error("集合更新的赋值字段重复")
    writes.set(use.field.id, use)
  }
  const reads = new Map<string, NonNullable<ApiUse["currencyRead"]>>()
  const updates: CurrencyUpdate[] = []
  for (const binding of bindings) {
    const { currency } = binding
    const read = reads.get(currency.id) ?? { field: currency, permission: "read", amountCount: 0 }
    read.amountCount++
    reads.set(currency.id, read)
    const amountWrite = writes.get(binding.amount.id)
    const currencyWrite = writes.get(currency.id)
    if (!amountWrite && !currencyWrite) continue
    if (binding.amount.nullable) throw new Error("集合更新不支持写入可空金额或其绑定的币种")
    if (amountWrite) amountWrite.currencyRead = read
    if (currencyWrite) currencyWrite.currencyRead = read
    updates.push({ binding, ...(amountWrite && { amountWrite }), ...(currencyWrite && { currencyWrite }) })
  }
  return updates
}

/** 多个金额可以共享一个币种。按字段身份、外键角色和读取阶段配对，不能按别名或列序猜测。 */
export function* currencyProjections(uses: readonly ApiUse[]) {
  const currencies = uses.filter(use => use.role === "read" && use.field.kind === "currency")
  for (const use of uses) {
    if (use.role !== "read" && (use.field.kind === "decimal" || use.field.kind === "currency")) {
      throw new Error("当前小数和币种只支持读取投影和集合更新赋值")
    }
    const ref = use.field.decimal?.currency
    if (!ref) continue
    const matches = currencies.filter(currency => currency.field.id === ref.fieldId &&
      currency.join?.from.id === use.join?.from.id && currency.stages?.[0] === use.stages?.[0])
    if (!matches.length) throw new Error("金额投影缺少同一关联角色的原币种投影")
    yield { amount: use, currencies: matches, span: ref.span }
  }
}
