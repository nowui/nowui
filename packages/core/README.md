# @nowui/core

从原文获取精确数与时间值。已有字段值可直接使用。

```ts
import { Decimal, Int64 } from "@nowui/core"

const count = Int64.parse("9007199254740993")
const rate = Decimal.parse("0.125")
if (count.ok && rate.ok) {
  const total = rate.value.multiply(Decimal.fromInteger(count.value + 1n))
  console.log(total.toString()) // 1125899906842624.25
}
```

每个入口都用 `parse(text)`。先检查 `ok`，成功取 `value`，失败取 `reason`。单次输入超过 1024 个 UTF-16 码元返回 `limit`，其余先检查完整格式（`format`），再检查值域（`range`）。原文中的空白不会自动删除。

| 入口 | 可解析的原文示例 | 成功值的 `toString()` |
| --- | --- | --- |
| `Int64` | `-0012` | 原生 bigint 的 `-12` |
| `Decimal` | `001.2300` | `1.23` |
| `DateOnly` | `2028-02-29` | `2028-02-29` |
| `TimeOnly` | `09:30` | `09:30:00.000000` |
| `LocalDateTime` | `2028-02-29T09:30` | `2028-02-29T09:30:00.000000` |
| `Instant` | `2028-03-01T01:00:00.000001+08:00` | `2028-02-29T17:00:00.000001Z` |

除 bigint 外，值之间用同类的 `left.compare(right)` 比较，依次返回 -1、0 或 1。只有 Instant 接受明确偏移或 Z。日期和钟点不读取设备的时区。

## 精确计算

整数在首次可能失真的运算前用 `Decimal.fromInteger` 提升。只接受安全整数或 bigint。`add`、`subtract`、`multiply` 保持精确值，`divide` 与 `round` 显式指定小数位数和舍入方式。

```ts
const average = Decimal.fromInteger(10n).divide(Decimal.fromInteger(3n), {
  scale: 2,
  rounding: "halfUp"
})
// average.toString() 为 "3.33"，恰好一半时向远离零的方向取值。
```

0.0.1 版把 Decimal 存为整数系数与小数位数。移除小数末尾的零后，系数最多 1000 位，小数位数最多 1000。解析超出该预算返回 `limit`。运算超限、除零、非法精度和不安全整数均抛出 `RangeError`。运算不会修改原值。

`toString()` 给出值的规范文本。字段传输时由 SDK 按合同另行检查精度、补足小数位，不能在编码时舍入。
