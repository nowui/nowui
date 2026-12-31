# @nowui/api

服务端用原生 TypeScript 声明模型、分页查询和按版本批量更新。业务声明由编译器静态读取，Rust Server 执行经过检查的计划。导入 SDK 不会执行查询。直接在 JavaScript 里调用 `db` 会报错。

- `Model` 声明一个主键和持久字段。静态的 `.fields` 保留字段信息，实例类型描述一行只读值。系统版本为 `bigint`。
- `Request.page` 声明筛选条件。输入可省略页码和页长，Server 只为缺项补入 1 和 20。`Response.page` 返回只读的 `list` 和 `bigint` 类型的 `total`。
- `api.query` 中用 `db.select` 选择响应行，`Field.via` 描述外键关联。`wherePresent` 仅在字段缺省时跳过，`false` 仍参与查询。
- 有唯一条件时用 `.one()`，结果是一行或 `null`。按有限键集取行用 `.list()`，全局前几项用稳定排序和 `.limit(k).list()`。按组限量另用 `.takePer()`。
- 分组后按合计排序，写 `.orderBy(row => db.value(row, Totals.fields.totalQuantity), "desc")`。聚合字段属于投影，极值保留来源类型。唯一性、结果上界、排序末尾是否含完整唯一键都需要编译器证明。
- `api.command` 中用 `db.update` 声明一次集合写入，先写 `set`，再用 `where` 匹配主键和旧版本，最后调用 `execute()`。逐项仅更新实际提供的列。

## 输入边界

`InputOf<typeof operation>` 与 `OutputOf<typeof operation>` 从声明推导。类型只表达可选项。操作描述的 `encodeInput` 供框架核对实际输入并产生 JSON，保留缺项、零值和显式清空的区别。版本使用正的 Int64，编码成十进制字符串。额外字段、显式 undefined、数组空洞、重复目标和空改动都会报错。错误路径使用从零开始的原项位置。

`decodeOutput` 检查响应形状，拒绝额外键、转义后重复的键和会丢精度的数字，再还原长整数、定点小数和四种时间。空命令确认只接受空正文。每批最多 100 项，分页每页最多 100 行，偏移不超过 100000。单份正文最多 256 KiB，嵌套最多 12 层，响应数组累计最多 1024 项。

## 装配与支持范围

模块用 `api.operations([操作])` 导出非空集合。应用在 `src/main.ts` 中默认导出 `application({ operations: [集合] })`。安装或导入不注册操作。应用的类型声明保留成员顺序、公开字段、错误和回执要求，不引用模块的私有请求类。

默认值只允许在创建时补充，局部修改保留原有缺项。可空与可选分别由 `nullable: true` 和 `.optional()` 表达。Model 的第二个参数描述联合唯一、条件唯一和索引，约束与外键回调供编译器读取。SDK 不执行这些回调。具体表、索引和外键是否生效须核实部署结果。

字段类型推导、创建映射、游标、互斥分支和错误类型可独立检查。能否交付以正式编译器接受的操作和目标运行时能力为准。操作元数据不授予调用权限，声明 `recovery: "receipt"` 也不提供回执存储或重放。
