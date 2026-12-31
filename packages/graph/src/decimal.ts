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

/** 多个金额可以共享一个币种。按字段身份、外键角色和读取阶段配对，不能按别名或列序猜测。 */
export function* currencyProjections(uses: readonly ApiUse[]) {
  const currencies = uses.filter(use => use.role === "read" && use.field.kind === "currency")
  for (const use of uses) {
    if (use.role !== "read" && (use.field.kind === "decimal" || use.field.kind === "currency")) {
      throw new Error("当前小数和币种只支持读取投影")
    }
    const ref = use.field.decimal?.currency
    if (!ref) continue
    const matches = currencies.filter(currency => currency.field.id === ref.fieldId &&
      currency.join?.from.id === use.join?.from.id && currency.stages?.[0] === use.stages?.[0])
    if (!matches.length) throw new Error("金额投影缺少同一关联角色的原币种投影")
    yield { amount: use, currencies: matches, span: ref.span }
  }
}
