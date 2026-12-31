# @nowui/api

服务端用原生 TypeScript 声明模型、查询与集合写入。业务声明由编译器静态读取，Rust Server 执行经过检查的计划。导入 SDK 不会执行查询。直接在 JavaScript 里调用 `db` 会报错。

- `Model` 声明一个主键和持久字段。静态的 `.fields` 保留字段信息，实例类型描述一行只读值。系统版本为 `bigint`。
- `Request.page` 声明筛选条件。输入可省略页码和页长，Server 只为缺项补入 1 和 20。`Response.page` 返回只读的 `list` 和 `bigint` 类型的 `total`。
- `api.query` 中用 `db.select` 选择响应行，`Field.via` 描述外键关联。`wherePresent` 仅在字段缺省时跳过，`false` 仍参与查询。
- 有唯一条件时用 `.one()`，结果是一行或 `null`。按有限键集取行用 `.list()`，全局前几项用稳定排序和 `.limit(k).list()`。按组限量另用 `.takePer()`。
- 分组后按合计排序，写 `.orderBy(row => db.value(row, Totals.fields.totalQuantity), "desc")`。聚合字段属于投影，极值保留来源类型。唯一性、结果上界、排序末尾是否含完整唯一键都需要编译器证明。
- `api.command` 中用 `db.update` 声明一次集合写入，先写 `set`，再用 `where` 匹配主键和旧版本，最后调用 `execute()`。逐项仅更新实际提供的列。
- `db.delete` 直接用 `where` 匹配键与旧版本再调用 `execute()`。修改和删除均只确认成功，不提供影响行数。
- `db.insert` 通过 `values((item, key) => …)` 取到生成的只读键。`execute()` 返回原项和键的只读配对。用 `flatMap` 收齐同层子项再一次写入。响应只交付明确声明的字段。

## 输入边界

`InputOf<typeof operation>` 与 `OutputOf<typeof operation>` 从声明推导。类型只表达可选项。操作描述的 `encodeInput` 供框架核对实际输入并产生 JSON，保留缺项、零值和显式清空的区别。版本使用正的 Int64，编码成十进制字符串。额外字段、显式 undefined 和数组空洞都会报错。错误路径使用从零开始的原项位置。

当前直接映射的更新合同由编译器检查，每个可选输入对应一个 `set` 赋值。编码时每项至少要出现一个这样的输入。只匹配主键与旧版本的删除合同不要求赋值。两种批量操作都拒绝重复键。更复杂的条件与赋值需要编译器提供确切映射，不能按提交的属性个数推断。

`decodeOutput` 检查响应形状，拒绝额外键、转义后重复的键和会丢精度的数字，再还原长整数、定点小数和四种时间。空命令确认只接受空正文。每批最多 100 项，分页每页最多 100 行，偏移不超过 100000。单份正文最多 256 KiB，嵌套最多 12 层，响应数组累计最多 1024 项。

传输层独立核对 HTTP 协议时使用 `await readResponse(response)`。按字节上限读取原始 UTF-8，与 `decodeOutput` 共用解析前的检查。返回值为 `unknown`，保留线上的十进制字符串，204 空确认返回 `undefined`。调用方仍须核对实际状态和预期合同。先调用 `response.json()` 会丢掉重复键和数字原文。

## 装配与支持范围

模块用 `api.operations([操作])` 导出非空集合。应用在 `src/main.ts` 中默认导出 `application({ operations: [集合] })`。安装或导入不注册操作。应用的类型声明保留成员顺序、公开字段、错误和回执要求，不引用模块的私有请求类。

默认值只允许在创建时补充，局部修改保留原有缺项。可空与可选分别由 `nullable: true` 和 `.optional()` 表达。Model 的第二个参数描述联合唯一、条件唯一和索引，约束与外键回调供编译器读取。SDK 不执行这些回调。具体表、索引和外键是否生效须核实部署结果。

字段类型推导、创建映射、游标、互斥分支和错误类型可独立检查。能否交付以正式编译器接受的操作和目标运行时能力为准。操作元数据不授予调用权限，声明 `recovery: "receipt"` 也不提供回执存储或重放。

## 生成候选客户端

构建侧先使用正式计划和本次明确批准的投影生成候选。以下命令要求已安装同版编译器和本包的命令行工具，第二步的目标目录不能已存在。

```sh
nowui-compiler candidate plan.json scope.json > candidate.json
nowui-generate-api candidate.json project-api
```

生成器核对格式、摘要、目标、完整字段及错误合同。当前只接收单键、有限键集、稳定排序限量三种查询，跨包读取只保留根操作。命令及回执、其他查询形状、扩展错误和未支持的字段类型均不能交付。输出包括独立的 `@project/api`、类型声明、公开路径映射和调用示例。所有文件写完后一次移入新目录，原版本保持不变。

可信宿主在装配时提供私有的 `@nowui/api-host@0.0.1`。可选 peer 只方便未装配宿主的工程做静态类型检查，防止包管理器自行获取宿主。运行时必须加载该依赖。模块装入时调用一次 `bind(context)`。宿主应按自身获准的提供方应用、消费工程、目标、构建和候选摘要核对上下文，在同一身份下返回接收 `(operationId, buildId, body)` 的传输函数。它负责向绑定的服务发送 JSON POST，交回未经解析的 `Response`。缺少宿主或绑定被拒绝时不能调用。宿主不能从公有标识推断授权，候选摘要只用于核对内容。

业务只从 `@project/api` 导入获准操作、`request` 和类型 `InputOf`、`OutputOf`、`ErrorOf`。调用形如 `await request(operation, input)`，无输入时显式传 `{}`。结果只读，版本还原为 `bigint`，未声明的响应字段、错误及无效原文会被拒绝。当前只生成候选，尚未进入发布与会话管理。
