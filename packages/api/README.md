# @nowui/api

服务端用原生 TypeScript 声明模型、分页查询和按版本批量更新。业务声明由编译器静态读取，Rust Server 执行经过检查的计划。导入 SDK 不会执行查询。直接在 JavaScript 里调用 `db` 会报错。

- `Model` 声明一个主键和持久字段。静态的 `.fields` 保留字段信息，实例类型描述一行只读值。系统版本为 `bigint`。
- `Request.page` 声明筛选条件。输入可省略页码和页长，Server 只为缺项补入 1 和 20。`Response.page` 返回只读的 `list` 和 `bigint` 类型的 `total`。
- `api.query` 中用 `db.select` 选择响应行，`Field.via` 描述外键关联。`wherePresent` 仅在字段缺省时跳过，`false` 仍参与查询。
- `api.command` 中用 `db.update` 声明一次集合写入，先写 `set`，再用 `where` 匹配主键和旧版本，最后调用 `execute()`。逐项仅更新实际提供的列。

## 输入边界

`InputOf<typeof operation>` 与 `OutputOf<typeof operation>` 从声明推导。类型只表达可选项。操作描述的 `encodeInput` 供框架核对实际输入并产生 JSON，保留缺项、零值和显式清空的区别。版本使用正的 Int64，编码成十进制字符串。额外字段、显式 undefined、数组空洞、重复目标和空改动都会报错。错误路径使用从零开始的原项位置。

本版只支持按主键和版本直接映射的更新数组。每批最多 100 项，请求体最多 256 KiB。分页独立限制为每页 1 至 100 行、偏移不超过 100000 行。编译器核对来源和映射，Server 独立执行授权和实际赋值检查。声明 `recovery: "receipt"` 表示恢复要求，本包不提供回执存储或重放。
