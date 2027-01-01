# 编译 API 工程

在框架根目录执行。请先为外部应用安装同版 SDK，将 `config` 设为对应应用的 `tsconfig.json` 路径。入口文件相对配置目录解析。下文按不同应用说明各项能力，运行前请切换到相应的配置。

比较启用与停用时，`config` 和 `disabledConfig` 分别指向两个版本的配置文件。

正式编译与编辑会话都以配置文件所在目录的实际路径为工程根。经目录链接打开同一工程时，跨包引用和源码位置保持一致。配置文件本身若是链接，入口仍相对于放置链接的目录解析。

```sh
pnpm install --frozen-lockfile
pnpm --filter @nowui/compiler run build
cargo build --locked -p nowui-compiler
export PATH="$PWD/target/debug:$PATH"
target/debug/nowui-compiler "$config" src/main.ts > target/enabled.json
target/debug/nowui-compiler "$disabledConfig" src/main.ts > target/disabled.json
target/debug/nowui-compiler diff target/enabled.json target/disabled.json
```

编译成功时标准输出为一份 `ApiPlan`。失败时退出码非零，诊断写到标准错误。保存候选版本时请使用新路径，确认成功后再交付。Node 只执行框架自己的前端，业务代码只参与官方 TypeScript 绑定和检查。

## 安装到独立工具目录

先完成上述构建。以下命令创建一个新工具目录，安装同版的 Rust 命令、npm 包及其 TypeScript 依赖。请将工具放在受信任的位置，与被分析的工程分开。

```sh
tool="$(mktemp -d)"
mkdir "$tool/bin"
cp target/debug/nowui-compiler "$tool/bin/"
pnpm --filter @nowui/compiler pack --pack-destination "$tool"
(
  cd "$tool"
  printf '%s\n' '{"private":true,"dependencies":{"@nowui/compiler":"file:./nowui-compiler-0.0.1.tgz"}}' > package.json
  pnpm install --ignore-workspace --ignore-scripts
)
export PATH="$tool/bin:$PATH"
"$tool/bin/nowui-compiler" --diagnostics=json "$config" src/main.ts
```

同平台迁移时保留 `bin/`、`node_modules/` 及其内部链接，并把新目录的 `bin` 放到编辑器与 Lint 的 PATH 首位。Rust 根据自身位置加载工具目录内的 `@nowui/compiler`。Cargo 默认构建目录 `target/<profile>/` 使用工作区根清单中的同版直接依赖。自定义产物目录请先按上面布局安装。前端与 Rust 双向校验版本，缺少依赖或版本不一致时停止检查。

## 供 Lint 和编辑器使用的诊断

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts
```

此选项只改变失败时的输出格式。成功退出 0，标准输出仍是同一份计划。失败时标准输出为空，标准错误为一份 JSON 对象。

| 字段 | 含义 |
| --- | --- |
| `kind` | `source` 表示源码错误，退出 1。`configuration` 表示配置或输入文件无效，`tool` 表示工具故障，均退出 2 |
| `diagnostics` | 每条含 `code`、`severity`、`message`、`suggestion` 和 `span`。区间相对配置目录，按 UTF-16 码元计数，左闭右开。无法定位时为 `null` |
| `truncated`、`omitted` | 仅交付前 32 条主诊断。截断时为 `true` 和未显示的条数，否则为 `false` 和 0 |

先处理 TypeScript 报出的错误，再进行 API 绑定与 Rust 语义检查。后两步遇到第一个阻断项停止，修复后需重新检查。工具中断、结果无效或进程无法启动时，调用方应保留检查未完成的状态。

## 如何核对结果

- 从工程根部的 `src/main.ts` 默认导出一次 `application({ operations: [...] })`。模块用 `api.operations([操作])` 具名导出集合，调用方通过直接依赖和 `exports` 公开子路径使用它。包在 `package.json` 中声明 `nowui.id`。应用、操作、模型和持久字段在声明旁写 `@nowuiId` UUIDv4，复制声明需要新身份。
- `assembly.imports` 记录实际模块路径。`assembly.groups` 记录集合定义、成员和选用位置。`selectedAt` 为 `null` 表示只看到声明。`operations` 与 `models` 只交付选中的操作和所需模型。实际权限和执行情况须由服务端另行核验。
- 路径相对应用配置目录。`revision` 覆盖编译选项、源码、模块元数据与 SDK 类型声明。`buildId` 是清空该字段后用 Rust 按结构定义顺序紧凑序列化整个计划所得的 SHA-256 十六进制摘要。该值用于核对内容，不能认证发布者。
- `diff` 先核对两份计划与各自的标识。`changes` 按永久身份比较，保留变化项、前后值、源码位置和受影响的 `operationIds`。`presence` 只说明两版中是否可见。仅凭缺失不能决定删除数据、解除权限或迁移旧意图。需要结合提供方和消费方发布记录复核。
- `Compiler.analyze()` 对 API 入口的内存草稿运行与正式编译共用的检查。`NUI1001` 定位不受支持的声明、绑定或表达式，`NUI2001` 定位 Rust 校验出的身份、装配或数据语义问题。

## 按文件判断引用是否查全

`Compiler.analyze()` 按本次入口实际加载并遍历的源码文件交付 `facts.coverage`，包括没有任何引用的文件。每条 `ReferenceCoverage` 保留源码版本、生产方 `@nowui/compiler`、相对路径和实际交付的引用数。新快照的文件修订从 1 开始。标准库和外部声明包不属于这个范围。

- `checked` 表示该文件的具名绑定已查完。只有这类文件才可以结合完整的引用和声明核对零匹配。
- `incomplete` 保留已定位的引用。存在解析或类型错误、无法确定目标、动态下标、批量重导出、跳过类型检查或批次不完整时，不能确认零引用。
- `pending` 仅用于原生产方撤下旧证据后等待更正，不带引用。同一源码的覆盖更正用递增的 `version` 和原修订号 `replaces`。

不存在记录表示没有覆盖证据。分析中断时不发布半份快照，不能由引用数组反推遍历过的文件。

## 生成获准范围内的客户端候选

构建侧从可信来源取得正式编译计划和独立批准范围。例子只选取独立读取应用中的键集查询。将示例的消费工程身份和构建标识替换为本次获准的完整值。禁止从待签发的计划自动批准操作。

```json
{
  "providerApplicationId": "f6748a02-b5d3-478c-8022-a843c9e1252e",
  "consumerProjectId": "<消费工程的规范小写 UUIDv4>",
  "target": "web",
  "buildId": "<获准的完整构建标识>",
  "operations": [{
    "operationId": "c2481b3b-533b-49e5-8898-113c770bc1c0",
    "input": ["ids"],
    "output": ["list.itemId", "list.name", "list.quantity", "list.version"]
  }]
}
```

```sh
target/debug/nowui-compiler "$config" src/main.ts > target/reads.plan.json
target/debug/nowui-compiler candidate target/reads.plan.json scope.json
target/debug/nowui-compiler diff previous.plan.json target/reads.plan.json --scopes previous.scope.json scope.json
```

第二条命令向标准输出写一份供 SDK 生成器使用的候选 JSON。批准的输入和输出路径必须与该操作全部公开字段一致。无输入时声明 `input: []`。单行输出按 `item.itemId` 等路径列出，即使未命中时整个 `item` 为 `null`。路径指公开别名，不能用内部列名代替。核对模块、根操作和应用直接导入的公开集合后，再用 `api/web/` 或 `api/app/` 核对目标端。

读取候选支持单键、主键集合、全局限量读取、普通分页、分组游标查询和按合计排序的分组限量查询，包含经服务转调的主键集合。单键和键集均必填。输出支持小写规范 UUID、限长文本、布尔值、安全整数、枚举、有符号长整数、正 64 位版本、日期、钟点、本地日期时间、瞬时、精确小数和币种。列表给出实际可返回的最大数量。生成时拒绝未选操作、缺失或重复的批准项和导出冲突。

候选按计划顺序交付，`candidateId` 是将自身置空后按原字段顺序紧凑序列化的 UTF-8 JSON 的 SHA-256 小写十六进制摘要。摘要仅供核对内容。编译器无法从提供方计划证明实际消费工程、调用身份、行权限或线上准入。生成候选不会发布或签发凭据。

最后一条命令独立核对两份计划及各自的批准范围，按操作永久身份比较提供方、消费工程、目标、公开合同和实际字段来源。构建版本、候选版本单独列出。只改未交付操作时，交付差异可为空。差异报告含内部来源，留在构建侧。

### 集合写入的离线合同

为每个提供方单独准备写入批准文件，沿用上面的工程、应用、目标和构建标识。命令须在 `operations` 中明确标注 `"kind": "command"`。读取项省略 `kind`，原读取批准不能授权写入。下面是 `apps/services` 的根操作 `itemWebChange` 的批准项。

```json
{
  "operationId": "5e08e8ff-17fd-4cb1-a1aa-ea6147661c7d",
  "kind": "command",
  "input": ["items.itemId", "items.version", "items.quantity", "items.memo"],
  "output": []
}
```

`apps/decimals` 的 `decimalSampleWebUpdate` 需要独立批准两笔金额、币种和读回字段。

```json
{
  "operationId": "a1f398cb-f679-4012-a6af-76bbdffd6371",
  "kind": "command",
  "input": ["items.sampleId", "items.version", "items.amount", "items.secondAmount", "items.currencyCode"],
  "output": ["list.sampleId", "list.version"]
}
```

分别将 `servicesConfig` 和 `decimalsConfig` 设为跨包更新应用和金额更新应用的配置文件路径。

```sh
target/debug/nowui-compiler "$servicesConfig" src/main.ts > target/services.plan.json
target/debug/nowui-compiler candidate target/services.plan.json approved-writes/services-scope.json
target/debug/nowui-compiler "$decimalsConfig" src/main.ts > target/decimals.plan.json
target/debug/nowui-compiler candidate target/decimals.plan.json approved-writes/decimals-scope.json
```

两例的 `batchUpdate` 均接收 1 至 100 项。主键和旧版本必填，直接赋值列可省略。每项至少提交一列，同批主键不能重复。`optional` 控制缺项，`nullable` 控制显式空值。日期时间输入沿用读取时的四种原类型。金额的 `currency` 指同一输入行的币种公开名。合同必须声明该输入，提交时省略币种须由执行端核对原值。创建和声明回执的命令仍不生成候选。

跨包调用只交付根操作。第一例的 `void` 只确认提交，第二例的 `list` 按原主键升序返回同批键和实际新版本。`diff --scopes` 会核对服务和模型归属、主键与旧版本、赋值列、有效输入限制、币种依赖、恢复声明和读回来源。

删除与互斥更新须分别批准，都只确认提交。删除只批准主键和旧版本。互斥更新的根输入只批准判别字段，两支各按声明键批准完整路径。合并两支的字段清单会丢失每一支的必填要求，编译器会拒绝这种批准。

命令候选只用于离线核对。实际调用还需要独立授权、逐列和逐行核权、提交身份保护及结果核验。命令在读取错误之外增加 `CONFLICT` 和 `COMMIT_UNKNOWN`。发送后的异步异常不能证明事务已回滚，提交结果未知时禁止自动重发。

### 分页与关联读取

主应用的 `itemWebList` 须单独批准以下路径。只批准公开别名，无需把内部关联键加入输出。

```json
{
  "operationId": "5a4ad79f-40a8-48f1-aaac-c04481beb2d2",
  "input": ["pageIndex", "pageSize", "enabled", "groupName"],
  "output": ["list.itemId", "list.name", "list.groupName", "list.quantity", "list.memo", "list.version", "total"]
}
```

本例四个输入都可省略，显式 `false` 参与筛选。页码和页长为正安全整数，缺省分别为 1 和 20，页长最多为 100。可在 `Request.page` 的第二个参数中收紧上限，例如 `{ maxPageSize: 10, defaultPageSize: 5 }`。默认页长不能大于上限。

候选的 `maxPageIndex` 描述语言层整数范围。还须用实际页长精确检查 `(pageIndex - 1) * pageSize <= maxOffset`。当前偏移预算为 100000，页长 20 时允许到第 5001 页，页长 1 时允许到第 100001 页。结果中的 `memo` 可为 `null`，`total` 是非负有符号 64 位整数，传输使用规范十进制字符串，客户端读取为 `bigint`。

分页候选按原条件顺序给出筛选字段。`optional` 决定能否省略，`nullable` 决定能否传入 `null`。批准范围须列全输入和输出，包括可选字段和总数。

本表等值筛选支持非空外键、布尔和文本。直接比较外键只使用本行的 UUID。文本包含和单跳关联筛选仍要求输入可省略且原列非空。差异检查分别核对输入约束、筛选方式和字段来源，即使公开类型相同，也能识别外键、目标模型或目标主键的变更。

## 只收紧当前请求的字段

直接在原模型字段上调用一次 `.with(...)`。允许缺项时，在末尾加 `.optional()`。以下三处分别来自独立工程的筛选、创建和更新请求。

| 输入路径 | 请求声明 | 实际限制 |
| --- | --- | --- |
| `groupName` | `Group.fields.groupName.with({ maxLength: 40 }).optional()` | 可省略。筛选最多 40 个 Unicode 标量值，响应仍允许 80 个 |
| `groups.items.name` | `Item.fields.itemName.with({ maxLength: 40 })` | 创建子项时必填，最多 40 个 Unicode 标量值 |
| `items.adjustment` | `Item.fields.adjustment.with({ min: -4, max: 8, nullable: false }).optional()` | 更新可省略。传入时只能是 −4 至 8 的整数，不能为 `null` |

未设置的边界沿用原字段。不得放宽任一侧、形成空区间或把非空字段改成可空。`nullable: false` 单独排除空值。省略更新字段时不赋值。创建操作的 `adjustment` 仍允许 −8 至 12 或 `null`，缺省取 0。输入限制不能保证旧数据也满足收紧后的范围，响应仍须直接投影原字段。

计划只在相应用途的 `inputConstraint` 中记录显式设置。`fieldId` 绑定模型字段，`sourceSpan` 指向请求中引用的列名，`span` 指向 `with` 的参数对象。外层 `inputSpan` 指向执行表达式中的取值处。普通 `diff` 用 `inputConstraints` 按输入路径比较有效值域，忽略源码偏移。仅收紧请求不会改变表结构。`diff --scopes` 按实际批准的输入输出核对交付差异。

## 核对普通整数和布尔字段

`Item` 用 `Field.integer({ min: -8, max: 12, nullable: true, default: 0 })` 声明 `adjustment`，用 `Field.boolean({ nullable: true, default: false })` 声明 `reviewed`。两个输入在创建和更新合同中都用原字段的 `.optional()`。

| 原项 | `groupWebCreate` 子项 | `itemWebUpdate` |
| --- | --- | --- |
| 缺少字段 | 使用该列的创建默认值 | 该列不赋值 |
| 明确传入 `0` 或 `false` | 分别写入整数零或布尔假 | 分别写入整数零或布尔假 |
| 明确传入 `null` | 仅可空列写入空值 | 仅可空列清空 |

普通整数范围为 −9007199254740991 至 9007199254740991。`min` 和 `max` 均含端点，下限不得超过上限。整数约束、默认值和比较常量直接写十进制整数。编译器先检查原文，拒绝可能被舍入的小数和指数写法。比较常量须是安全整数，不能将比较阈值截到列的上下限。可空整数列可以参与本表排序，也可用于按合计取前几组。分组谓词和游标页的组内合计仍要求非空列。

在计划中，`default` 为 JSON `null` 表示没有默认值，字符串 `"null"` 表示创建时默认写入空值。零和假分别保留为 `{"integer":0}`、`{"boolean":false}`。`diff` 会指出可能用到默认值的创建操作，包括省略整列赋值的入口。修改默认值不会回填旧数据。

候选仅交付批准的输出字段。整数输出带有效 `min`，仅当上限低于安全上界时才带 `max`。布尔输出的 `kind` 为 `boolean`。两者都保留 `nullable`，不下发创建默认值。显式声明安全端点与省略对应边界具有相同的结构和公开值域。

## 核对枚举与有符号长整数

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts
```

示例将 `state: Field.enum(["A", "a", "甲", "😀"])` 投影为 `status`。从 `projection` 的公开名沿 `field` 回到原模型字段，再核对所属模块、模型和字段的永久身份。该字段的 `enumValues` 按源码顺序列出每个允许的 `key` 和字面量的 `span`，不能据此判断某一行的实际值。

枚举键使用非空字符串字面量。解码后区分大小写，保留 Unicode 原形，拒绝重复键、孤立代理码元和 U+0000。仅换序或等价转义不会改变结构摘要。`diff` 用 `enumValuesAdded` 提醒核实旧消费者。删除或替换键产生 `enumValuesRemoved`，须先核对存量、在途任务、旧写入者及所有消费者，明确处置规则。

`delta: Field.int64({ nullable: true })` 的非空值为 −2⁶³ 至 2⁶³−1 的整数，TypeScript 使用 `bigint`，JSON 使用规范十进制字符串。零传 `"0"`，空值传 `null`。可空的输出字段仍须出现。版本至少为 1，分页总数至少为 0。实际数据的取值和编码由运行时与客户端分别核验。

按本次构建的独立批准范围生成候选。范围须完整列出 `list.valueId`、`list.status`、`list.delta`。

```sh
target/debug/nowui-compiler "$config" src/main.ts > target/values.plan.json
target/debug/nowui-compiler candidate target/values.plan.json values-scope.json
```

公开的 `status.values` 按 UTF-8 字节升序交付，保留大小写、组合字符和补充平面字符。构建侧的 `diff --scopes` 会比较公开值域和实际字段身份。只调整枚举顺序仍须按新构建核准，公开合同不变。增删键会改变公开合同。候选不携带原列名、源码位置或数据行。

## 核对精确小数和金额

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts > target/decimals.plan.json
target/debug/nowui-compiler candidate target/decimals.plan.json decimals-scope.json
```

`DecimalSample` 用 `Field.decimal({ precision: 6, scale: 6 })` 声明普通小数。金额用 `Field.decimal({ precision: 18, scale: 2, currency: "currencyCode" })`，同一模型中的 `currencyCode` 用 `Field.currency()` 声明。两个字段的声明顺序不限。

总位数 `precision` 为 1 至 1000，小数位数 `scale` 为 0 至总位数。整数部分最多占 `precision - scale` 位。两者相等时仍可表示 `"0.000001"` 这样的纯小数。JSON 用固定小数位的十进制字符串，零位时省略小数点。币种用三个大写英文字母。禁止用浮点、特殊值或隐式舍入代替原值。

从 `price` 的投影回查 `amount`，再从 `decimal.currency.fieldId` 找到原币种字段。`span` 指向模型中的币种名字符串。同一行必须投影这个字段，可以另取别名 `unit`。沿外键读取时，金额和币种必须经过同一外键。服务端还须在查询前分别核准两个字段的读取权限。

### 核对金额的公开投影

`decimals-scope.json` 只批准当前构建的查询 `decimalSampleWebList`，输入为 `[]`。输出须列出 `list.sampleId`、`list.fraction`、`list.price`、`list.unit`、`list.secondPrice`、`list.version`、`list.createdAt` 和 `list.updatedAt`。最多返回 10 项。每列都要显式批准，系统时间以非空 `instant` 交付，服务端按原列分别核对读取权限。

候选只支持本行直接投影的小数和币种。两笔金额均为 `decimal`，保留 `precision: 18`、`scale: 2` 和 `currency: "unit"`。`unit` 是币种列的公开名，同一原币种字段只允许一个公开名。普通小数 `fraction` 的总位数和小数位数均为 6，省略 `currency`。客户端用同版 `@nowui/core` 的 `Decimal` 解析，按声明位数无损回编码并逐字核对原文。

`diff --scopes` 在 `contract` 中比较精度、小数位数和公开币种名。构建侧的 `output` 按 `source.fieldId` 核对实际来源，金额另带 `source.currencyFieldId`。即使两个公开字段类型完全相同，互换金额列或系统时间列也会显示来源变化。内部身份不会进入客户端候选。

### 局部更新金额

独立工程的 `decimalSampleWebList` 还返回 `secondPrice`、`version`、`createdAt` 和 `updatedAt`。两笔金额分别来自 `amount` 和 `secondAmount`，共用同一 `currencyCode`。普通命令 `decimalSampleWebUpdate` 接收 1 至 100 项。每项必须带主键和旧版本，修改列按各自来源声明为可选输入。

```ts
db.update(DecimalSample, input.items)
  .set(item => ({
    amount: item.amount,
    secondAmount: item.secondAmount,
    currencyCode: item.currencyCode
  }))
  .where((item, row) =>
    row.sampleId === item.sampleId && row.version === item.version
  )
  .execute()
```

编译器要求直接取同一原项中对应字段的值。两列精度相同也不能互换。只更新一笔金额时允许省略币种，执行器须核对原币种。显式提交相同币种不强制补传另一笔金额。实际换币时，两笔非空金额都须显式提供，金额数值相同也要按字段是否出现分别判断。执行器须在同一事务中按目标集合核权、锁定并核对原值和版本，按每项实际字段写入。

`diff` 的操作属性 `write` 只列出声明的赋值。`currencyChecks` 按金额字段 ID 指向币种字段 ID，供核对可能依赖的原值。实际换币、实际写入列和授权结果须查执行证据。小数与币种暂不支持创建赋值、筛选、排序、计算或聚合。

### 命令结果

需要继续编辑时，`decimalSampleWebUpdate` 在操作上声明 `response: DecimalSampleWebUpdateResponse`。只选择原键和本次写入后的版本。

```ts
class UpdatedSample extends Response({
  sampleId: DecimalSample.fields.sampleId,
  version: DecimalSample.fields.version
}) {}

class DecimalSampleWebUpdateResponse extends Response({
  list: Field.array(UpdatedSample)
}) {}
```

在同一个 `execute(input)` 内，紧接上面的更新链写下读回和返回语句。`db.update(...).execute()` 仍返回 `void`。

```ts
const ids = input.items.map(item => item.sampleId)
const list = db.select(UpdatedSample)
  .from(DecimalSample)
  .where(row => ids.includes(row.sampleId))
  .orderBy(row => row.sampleId, "asc")
  .list()
return { list }
```

编译器核对完整原项集合、同一模型主键、升序和两列来源。行字段可以取公开别名。截取部分键、追加条件、计算新版本或借用其他模型的同名列都会被拒绝。服务端须独立核准行范围、读回、筛选和排序权限，用已按键核实的 `RETURNING` 实值按主键升序交付。版本用正 Int64 十进制字符串传输。

创建命令 `groupWebCreate` 按原父项交付 `groups[].groupId`。直接返回的生成键保留原主键名。两种结果数组的容量都须覆盖输入上限，默认和最大容量为 100。服务须在提交前逐项核对归属、列、顺序、数量和编码，失败时整批回滚。只有确认提交后才交付结果。

计划 `result` 保留数组声明、实际返回位置、容量和公开投影。更新还保留 `orderBy` 和 `readBack` 的取键、筛选与读取位置。`diff` 在 `output` 中比较公开名、原字段身份、声明顺序、交付顺序和容量。只移动源码不改变结果合同。

只确认的操作省略 `response` 和返回语句，成功时返回 HTTP 204。当前互斥分支、服务转调和声明回执的更新都不支持结果读回。

## 核对模型的唯一组合与普通索引

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts
```

独立示例的 `GroupLink` 用 `linkId` 作为唯一的行主键。`sourceId` 和 `targetId` 是指向同一 `Group` 的两个非空外键。模型工厂的第二个参数写成以下形式。

```ts
fields => ({
  unique: [[fields.sourceId, fields.targetId]],
  indexes: [[fields.targetId]]
})
```

唯一组合要求同一对来源和目标不能重复，反向的一对可以存在。用 `.one()` 查询这对关系时，来源和目标都要匹配。普通索引供按目标查找，不能证明目标唯一。

编译器核对回调形参和成员的实际声明。无条件组合的 `span` 指向内层数组，每个成员记录原字段的 `fieldId` 和完整访问的 `span`。不为组合新增手写身份。键只接受本模型的直接非空字段，拒绝重复成员、计算访问和展开。

当前 PostgreSQL 目标每组允许 1 至 32 个键。主键和无条件唯一组合已经提供相同键序的索引，不能再重复声明。不同键序或单独按目标反查的索引可以保留。

### 条件唯一与瞬时字段

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts > target/runs.plan.json
target/debug/nowui-compiler candidate target/runs.plan.json runs-scope.json
```

`GroupRun` 将 `endedAt` 声明为 `Field.instant({ nullable: true })`。以下约束只要求同一组最多有一条未结束的记录。已结束的记录可以有相同的时间。

```ts
fields => ({
  unique: [{ fields: [fields.groupId], where: row => row.endedAt === null }]
})
```

当前条件只支持本行可空字段严格等于 `null`。组的 `span` 指向整个对象，`predicate` 记录条件字段的永久身份、比较和字段访问的源码位置。按 `groupId` 用 `.one()` 查未结束的记录时，同一条 `where` 还须判断 `row.endedAt === null`。条件唯一不能用作外键目标，也不保证查询会选用该索引。

`runs-scope.json` 只批准本次构建的 `groupRunWebList`，输入为 `[]`，输出为 `list.runId`、`list.groupId` 和 `list.endedAt`。前两列为非空 `uuid`。第三列为可空 `instant`，必须出现。非空值用同版 `@nowui/core.Instant` 解析并核对 UTC 六位微秒的规范原文。

含条件唯一的模型当前只允许为直接读取本表、按主键升序限量的查询生成客户端候选。这里按 `runId` 取前十项，允许同组出现多条历史记录。服务仍须核实数据库约束、可见行、三列读取和主键排序权限。

`groupId` 只返回本行的外键值。编译器核对同模块内的目标模型和非空主键。构建侧 `diff --scopes` 用 `output` 中的 `source.fieldId` 区分外键角色，用 `source.reference` 记录目标模型与目标主键身份。直接投影时 `join` 为 `null`，不读取目标表，也不向客户端交付这些身份或条件谓词。

### 日期、钟点、本地日期时间与瞬时

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts > target/calendar.plan.json
target/debug/nowui-compiler candidate target/calendar.plan.json calendar-scope.json
```

`calendarSampleWebList` 按主键升序取前十条记录。投影中的 `day`、`clock` 和 `local` 分别指向原模型的三个独立字段。应用须在自己的 `package.json` 中声明工程身份与直接依赖。

| 字段工厂 | 计划中的类型 | JSON 字符串格式 | PostgreSQL 目标类型 |
| --- | --- | --- | --- |
| `Field.dateOnly()` | `dateOnly` | `YYYY-MM-DD` | `date` |
| `Field.timeOnly()` | `timeOnly` | `HH:mm:ss.ffffff` | `time` |
| `Field.localDateTime()` | `localDateTime` | `YYYY-MM-DDTHH:mm:ss.ffffff` | `timestamp` |
| `Field.instant()` | `instant` | `YYYY-MM-DDTHH:mm:ss.ffffffZ` | `timestamptz` |

只有瞬时使用 UTC。前三种类型不带时区，不能附加偏移或 `Z`。年份限 0001 至 9999，按真实日历检查闰日。钟点精确到六位微秒，拒绝 24 时、闰秒和额外精度。SDK 和运行时检查实际值，编译器保留所声明的类型和每处来源。同一字段从本地日期时间改成瞬时会产生 `conversionRequired`，需要明确的转换规则，不能从部署环境推断时区。

四种字段都默认非空。`nullable: true` 允许显式写入 `null`。创建时要省略该字段，还需声明 `default: null`。更新时省略可选字段会保留原值。当前不支持非空时间默认值。

本次构建的 `calendar-scope.json` 只批准 `calendarSampleWebList`，输入为 `[]`，输出须列全 `list.calendarId`、`list.day`、`list.clock` 和 `list.local`。候选的 `maxItems` 取查询上限 10。每列保留公开名、类型和可空性。客户端用同版 `@nowui/core` 的 `DateOnly`、`TimeOnly`、`LocalDateTime` 解析并核对规范回编码与原文完全一致，防止自动补位掩盖精度缺失。

`diff --scopes` 将类型和可空性变化记入 `contract`，将同类型字段换源记入 `output`。外键值与瞬时（包括系统时间）只支持本表直接投影。分页查询的主模型或关联模型含条件唯一约束时，拒绝生成候选。

### 只读的版本和系统时间

每个模型的末尾依次是 `version`、`createdAt`、`updatedAt`，物理列为 `version`、`created_at`、`updated_at`。编译器在模型永久身份后分别加上 `/version`、`/createdAt`、`/updatedAt`，源码位置指向模型名。三列非空，计入 64 列上限。包括主键在内，最多自行声明 61 列。声明不能占用这些物理列名，也不能将系统字段加入唯一组合或普通索引。

需要返回系统时间时，在响应中直接投影 `DecimalSample.fields.createdAt` 和 `DecimalSample.fields.updatedAt`。按实际读取的列分别核权。两列都使用六位微秒的 UTC 瞬时格式。创建时服务端以同一可信时刻填写两列。更新时服务端在同一条写入语句中维护 `updatedAt`，保留 `createdAt`。回滚时一并撤销。时钟不保证严格递增，更新和删除仍须核对旧 `version`。

`diff` 会标出读取或维护这些列的操作。系统生成的时间不会出现在创建输入或更新的 `set` 中。旧表增加时间列时，须先核实历史来源和逐行回填规则。编译器只给出迁移建议，不会把迁移时刻填作历史时间。

## 核对结构与迁移建议

```sh
target/debug/nowui-compiler diff previous.json candidate.json --evidence evidence.json
```

`previous.json` 应从发布档案取得，`candidate.json` 由当前工程编译。没有核对资料时省略 `--evidence` 即可比较候选声明。两版 `buildId` 通过校验只能确认各自内容一致。成功生成报告时退出 0，迁移是否缺少依据须另查 `migration.status`。

- `structureChanged` 比较两版已选模型的结构摘要。按永久身份排序，包含所属模块、物理表列、类型、外键目标、默认和约束。源码位置、文件顺序、操作筛选及其他接口变化不参与结构摘要。摘要相同仍须检查 `changes` 中的合同变化。
- `proposals[].changeIndex` 从 0 开始指向 `changes`，可复查旧值、新值、源码行和受影响的操作。相同身份更改物理名为 `rename`。同一位置换身份为 `sameNameReplacement`，分别保留两个身份和 `conflictingId`。`notInTarget` 只说明本次不可见。停用模块不能据此清表。
- `constraintTightened` 包括文本长度缩短、整数下限升高及禁止空值。核对存量、所有写入者和处置规则前阻断。复杂转换与归属变更须单独给出规则。
- 小数按 `decimal` 中的总位数和小数位数一起比较。整数位或小数位任一减少都算收紧。从 `(18, 2)` 改到 `(19, 4)` 会少一位整数，改到 `(19, 3)` 则放宽范围。两例都改变固定小数位，提议中的 `encodingChanged` 为 `true`。只扩大整数位容量时该标志为 `false`。放宽仍须核对旧读者和回退条件。
- 金额新增、删除或更换币种绑定时，`currencyFieldId` 按永久身份比较，产生 `currencyBindingChanged`。须核实原币种、存量金额、在途任务和消费者。`unsupported` 中的 `decimalDataPreflight` 表示编译器不扫描实际数据。授权执行方仍须在转换前检查每个原值是否有限、能否无损表示。
- `uniqueChanged` 和 `indexesChanged` 分别提示核对唯一保护和普通索引。外层组合按集合比较，组内保留字段身份和顺序。唯一组合变化须先核实重复值、旧写入者和实际保护范围。普通索引变化须复核访问成本。这些提议不执行结构变更。

核对资料由获授权的发布方提供，采用一个 JSON 对象。只填写已取得的事实。缺少资料时保留缺口。

| 字段 | 来源与范围 |
| --- | --- |
| `targetDigest` | 独立取得的预期目标库与环境摘要 |
| `dataState` | 已核实存在数据用 `present`，已核实为空用 `empty`，未确认用 `unknown` |
| `ledger` | 已发布账本的 `releaseId`、`targetDigest`、`buildId`、`structureDigest`、`migrationDigest`。结构摘要应来自当时归档的目标结构，迁移摘要应来自已执行原件。缺失时传 `null` |
| `verification` | 运行时 `nowui-server verify` 对上版计划取得的一份完整报告。核对目标、版本、模型与列映射、新写入保护和存量验证。缺失时传 `null` |

上版模型只要声明了任一类组合，对应的 `verification.models[]` 就需要同时报告 `unique` 和 `indexes`。两者均为二维数组，每个内层数组按目标库实际键序列出本模型字段 ID。显式空数组表示此类已核对且没有符合的组。不能从计划回填实证。没有组合声明的模型沿用原有核对范围。

- `unique` 只记录无条件唯一。上版有条件唯一时还要报告 `partialUnique`，每项含有序字段 ID 数组 `fields` 和 `predicate` 的 `kind: "isNull"`、`fieldId`。缺记录会额外报告 `partialUniqueCoverageUnknown`。显式空数组表示已查但没有匹配的保护。条件字段或键序变化会产生 `partialUniqueChanged` 提议，需要重新核对保护范围。
- 唯一保护、实际表列、写入或存量验证等必要证据不符时，报告 `protectionUnconfirmed`。
- 上版有带锁删除时，按根操作逐项核对 `deleteLocks`，转调还要核对服务及提供模块。上版有整组读取或保存时，核对 `collectionVersion` 的范围外键、父主键和写入口。一次保存的删除和新增只占一个根操作，还须核对 `save` 中的锁和成员外键。新写入保护与存量覆盖各自提供依据。
- 普通索引缺少核对记录时，报告 `indexCoverageUnknown`。已经核对但未匹配或运行时报告了 `indexDifferences` 时，报告 `indexCostReviewRequired`，由授权方复核实际访问成本。原始索引差异按模型 ID 留在 `migration.basis.indexDifferences`。两者都阻断迁移建议的进一步确认，写入保护仍按独立证据判定。

`blocked` 表示存在 `blockers`。已有数据却缺账本会报告 `existingDataWithoutLedger`，禁止自动建立基线。部署快照不能补齐账本。即使输入一致，`reviewRequired` 仍需独立授权的执行器按 `executorChecks` 加锁、核对原件和实际目录，验证并发回填、切换和恢复条件。编译器不执行 DDL，不授予清退或回退权限。

## 单独核对有界读取

```sh
target/debug/nowui-compiler "$config" src/main.ts
```

从 `db.select(Row).from(Item)` 开始，在一条链内完成读取。用 `const` 接收结果并直接返回对应的响应字段。当前只支持单模型直接投影。计划在 `boundedQuery.bound` 中记录选择依据，`resultMaxItems` 单独表示响应数组容量。

| 读取方式 | 编译检查与结果 |
| --- | --- |
| `.where(row => row.itemId === input.itemId).one()` | 请求键与行键必须来自同一完整主键。响应字段决定是否允许空结果。多行须报错 |
| 按模型的 `unique` 声明调用 `.one()` | 在同一条 `where` 中用 `===` 逐一匹配完整键。每个键须为本模型的非空直接外键，请求必须复用该字段且同名必填。单列和多列沿用同一写法。条件唯一还须满足声明的判空条件 |
| `.where(row => input.ids.includes(row.itemId)).list()` | `ids` 用 `Field.array(Item.fields.itemId, { maxItems: 100 })` 声明。空集匹配零行，重复键不扩行。仅限制外键无法证明明细有界 |
| 按复合唯一键取集合 | 在同一次 `some` 中，用当前数组项的字段逐列匹配同一行。拆开各列会把不同项的值配在一起，编译器会拒绝 |
| `.orderBy(row => row.quantity, "desc").orderBy(row => row.itemId, "asc").limit(10).list()` | 省略 `request` 并使用 `execute()`。全局上限为 1 至 100 的整数常量，末项必须是主键。`limit(1)` 仍返回列表 |

允许空结果时，响应字段用 `Field.object(Row, { nullable: true })`。未命中时返回 `null`。按主键读取时，计划记录 `one`。按唯一组读取时，计划记录 `uniqueOne`，必须能确定唯一一组声明，暂不支持排序、Service 转调或生成客户端候选。

要求命中时，根操作须按完整主键或完整唯一组读取。条件唯一还须满足声明中的判空条件。响应字段用 `Field.object(Row)`。操作在 `errors` 中声明一个错误码。用 `const` 接收 `.one()` 的结果后，立即用 `=== null` 判空。空结果分支返回 `api.fail`，错误码必须与本操作声明一致。成功时返回原行。计划用 `onMissing` 记录错误码和源码位置。

主键查询获准生成客户端时，允许空结果的操作交付 `nullableObject`，要求命中的操作交付 `object` 和本操作声明的错误码。即使两个操作的输入和输出路径相同，也须按各自的操作身份核准。

按复合键取集合时，计划记录 `uniqueSet`。每项必须完整匹配一组无条件唯一键，包含 2 至 32 个非空直接外键。请求项按原字段同名声明，数组最多 100 项。查询按本表主键升序返回，暂不支持 Service 转调或生成客户端候选。

列表字段用 `Field.array(Row)`，必须允许空集，容量须覆盖声明的最大结果。显式声明排序时须用主键收尾。授权范围、多行冲突及实际数据库读取由运行时核验。

## 单独核对同步 Service

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts
```

示例从同一直接依赖的公开子路径具名导入函数和合同，可用导入别名。提供方用 `export function` 和声明前的 `@nowuiId` 标明公开身份，显式标注输入与返回类型。服务不能反向引用入口专属合同或投影。

- 根查询 `itemWebLookup` 直接返回 `lookupItems(input)`。最终按有界主键集合读取。间接写入的诊断指向真实 SDK 成员，`related` 依次给出途经的具名调用和回调。
- 根命令 `itemWebChange` 直接调用一次 `changeItems(input)`。服务显式返回 `void`，只执行一次 `db.update` 集合更新。批次为 1 到 100 项，每项核对原主键和旧版本，只赋值实际提供的可选列。整个批次沿用根事务与授权。

当前只支持原输入逐跳直传。提供方可经本模块的具名私有函数同步转调，总计最多 32 层。递归、异步、重组实参、额外效果和无法判定的调用均会阻断。编辑器先分析入口，随后可用上一版已经加载的工作区源码相对路径提交内存草稿。

`operations` 中只有选中的根操作。每一跳的函数身份、模块、声明、调用、实参和形参位置保存在 `serviceCalls`，私有函数的 `serviceId` 为 `null`。版本比较按公开服务身份和实际读写语义关联受影响的操作。

集合更新未声明回执时，计划中 `recovery` 明确为 `null`。直接更新的 `"receipt"` 只表示恢复要求。当前服务转调和离线候选都不接受该声明。两类命令都需要运行时保护提交身份，提交未知时禁止重发。相同键和旧版本的并发更新只允许一次成功，部分命中须整批回滚，任一项缺少用途权限须零写入。这三项需要在授权的数据库环境中另行验证。

## 可空列的排序

普通分页和有界列表可按本模型的可空字段排序。升序和降序都把空值放在最后，末项按本表主键打破并列。布尔、小数和币种仍不能排序。分组预览、服务转调、关联排序和客户端候选暂不支持可空排序键。

## 普通分页的可空关联

单跳 `Field.via` 展示时，外键和目标列中任一项允许为空，投影值就可以是 `null`，响应中仍须包含该字段。编译器分别核对外键角色和目标字段。外键变为可空时，差异报告会在输出来源的 `requiredReadKeyId` 标出需要单独核对读取权限的外键。

当前可空外键仅用于这类展示。关联筛选、关联排序、直接读写该键和生成对应的客户端候选均未开放。

## 普通分页的筛选输入

必填输入用 `where`，可省略的输入用 `wherePresent`。能否省略由请求声明决定，能否传 `null` 取决于原字段和请求对它的限制。必填输入或可空列目前只支持本表字段直接等值比较。

`wherePresent` 的第一个参数可以直接读取原输入属性，也可以使用在 `execute` 中直接绑定该属性的局部 `const`。只有缺项才跳过筛选。编译器会指出可能改变 `false`、空串或 `null` 的默认值表达式。

每次筛选都会返回新的查询。请从 `db.select` 连续写到查询终点。丢弃返回值时，诊断会指向未接续的调用。

计划按调用顺序保留每个筛选的输入和原列位置。编译器重读计划时据此核对必填标记，避免把必填条件当成可选条件跳过。

## 普通分页中的关联存在条件

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts
```

没有自定义筛选时直接写 `request: Request.page({})`，有自定义筛选时使用具名请求类。两者都能用工厂的第二个参数收紧页长。查询在排序前用 `whereExists` 判断父项是否有满足条件的子项。

- `groupWebSameItem` 调用一次 `.whereExists(Item.fields.groupId, qualifies)`。`qualifies` 返回 `item.enabled && item.quantity > 0`，两个条件必须在同一条可见子项上成立。
- `groupWebSeparateItems` 分别传入 `isEnabled` 和 `hasQuantity` 调用两次。每次都必须找到匹配的可见子项，允许两次匹配不同的子项。

外键必须非空并指向父模型。具名谓词与分组查询共用同一套检查。计划的 `exists` 按调用顺序保留外键、子项条件和源码位置，没有调用时省略。条件编号先排全部 `filters`，再逐组展开必需的 `conditions`。每组至少一项，合计最多 64 项。

两个操作分别批准，沿用 `page` 合同。两项的输入路径都是 `pageIndex` 和 `pageSize`，输出路径都是 `list.groupId`、`list.name` 和 `total`。固定的子项条件不会成为客户端输入。

```sh
target/debug/nowui-compiler "$config" src/main.ts > target/exists.plan.json
target/debug/nowui-compiler candidate target/exists.plan.json exists-scope.json
```

`diff` 和 `diff --scopes` 按每次调用比较父子模型、主外键、条件字段的永久身份以及运算符和值。把一次调用里的两个条件拆成两次调用，即使公开字段相同，也会在 `exists` 中报告差异。父子权限、父项去重、总数与分页共用快照由运行时验证。

## 分组查询支持范围

游标查询按父模型主键排序。一个具名函数用同一子项的布尔相等、整数相等或大于条件做筛选，可用 `&&` 连接。父页按关联存在入选，空页直接返回。汇总和预览复用同一页内键集合和原筛选函数。子项排序以主键收尾，`takePer` 与响应数组的上限必须相同，范围为 1 至 100。

汇总包含按关联键分组的计数和非空整数合计。本地 `Map` 用于按原父键对齐，缺项必须返回声明的错误。编译器逐步检查实际绑定，拒绝丢弃的新查询、回调中的额外操作和逐组查库。计划中的 `sites` 可反查各处使用位置。授权范围、读取快照与实际 SQL 数量由运行时核验。

每个分组查询只声明一个缺项错误，例如 `errors: ["INCOMPLETE_GROUP"]`。对应的 `api.fail("INCOMPLETE_GROUP")` 须逐字一致。错误码以大写英文字母开头，后续只允许大写英文字母、数字和下划线，总长 1 至 63 字节。禁止重复声明或占用 `FORBIDDEN`、`COMMIT_UNKNOWN` 等框架错误码。编译器在编辑、正式编译和重读计划时都核对错误码，其他查询的错误集合保持不变。

### 分组游标查询的候选

主应用中的 `groupWebList` 使用独立的批准项。父行和预览内的 `name` 须分别核准。

```json
{
  "operationId": "b80dc843-59db-40b1-b014-f06ae8c4f14e",
  "input": ["cursor", "pageSize"],
  "output": [
    "list.groupId", "list.name", "list.itemCount", "list.totalQuantity",
    "list.items.itemId", "list.items.name", "list.items.quantity", "list.hasMore", "next"
  ]
}
```

```sh
target/debug/nowui-compiler "$config" src/main.ts > target/main.plan.json
target/debug/nowui-compiler candidate target/main.plan.json groups-scope.json
```

输入和输出均为 `cursorPage`。首屏可传 `{}`，页长默认 20，范围 1 至 100。输入的 `cursor` 和 `pageSize` 均可省略，不能传 `null`。客户端按最多 4096 个码点原样传回游标，服务负责核准。输出必须带 `next`，没有下一页时为 `null`，空页也一样。

本例每组的 `itemCount` 为正 Int64，`totalQuantity` 为有符号 Int64，两者均用十进制字符串传输。预览长度等于组内计数与 `preview.maxItems` 的较小值。仅当计数超过该上限时 `hasMore` 为真。主列表是否续读只看 `next`。本查询在通用错误之后追加 `INCOMPLETE_GROUP`，其他操作不会继承。

`diff --scopes` 在构建侧保留父键与子项外键、筛选条件、合计来源、父页和组内排序、预览字段与数量、标志名称及声明错误。客户端候选只交付公开合同。

### 按合计取全局前几组

```sh
target/debug/nowui-compiler --diagnostics=json "$config" src/main.ts > target/totals.plan.json
target/debug/nowui-compiler candidate target/totals.plan.json totals-scope.json
```

`itemWebTopGroups` 省略 `request`，用 `execute()` 返回 `{ list: top }`。投影 `ItemTotals` 声明原分组键、`Field.count()` 和 `Field.sum(Item.fields.quantity)`。调用按以下顺序完成。

```ts
const top = db.select(ItemTotals)
  .from(Item)
  .where(qualifies)
  .groupBy(item => item.groupId)
  .orderBy(item => db.value(item, ItemTotals.fields.totalQuantity), "desc")
  .orderBy(item => item.groupId, "asc")
  .limit(10)
  .list()
```

当前按单个非空外键分组，合计来源限本模型的普通整数。先按投影中的同一合计降序，空值排在最后，再按分组键升序打破并列。全局上限为 1 至 100 的整数常量。输出数组须允许空集，容量须覆盖上限。示例最多返回十组，每组一行。

合计列可空时，`Field.sum` 的类型为 `bigint | null`。计数包括合计列为空的入选行。组内该列全部为空时合计是 `null`，数值相抵时是 `0n`。普通 `diff` 同时核对合计与排序所依赖的原列身份及可空性。含可空合计的查询暂不生成客户端候选。

还可以用 `Field.min` 和 `Field.max` 取本模型普通整数列的极值。每个结果都要有独立名称，全组投影最多 32 项。极值沿用原列的取值范围和可空性。计划的 `extrema` 依声明顺序记录运算、名称和原列位置。普通 `diff` 在 `aggregate` 中报告运算或来源变化。含极值的查询暂不生成客户端候选。

在 `totals-scope.json` 中单独批准该操作，输入路径为 `[]`，输出路径为 `list.groupId`、`list.itemCount` 和 `list.totalQuantity`。候选的 `maxItems` 取自 `limit(10)`，即使响应数组容量是 100，最多也只交付 10 组。计数和合计都用非空 Int64 十进制字符串传输。每个返回的组至少有一项，只有计数的下限是 1，合计保留完整的有符号范围。错误沿用七个通用查询错误。

计划 `aggregateQuery` 记录条件、分组键、计数、合计、排序与上限的源码位置。`diff --scopes` 按实际字段身份核对筛选、分组、合计和两个排序项。返回本行外键时还会比较它指向的模型及主键身份，无需读取关联行。执行端须先核权，在数据库内分组、排序和限量，按原精度检查合计范围。

## 无分组总计

没有入选行时，总计仍返回一行，计数为零，合计为 `null`。投影中各声明一次 `Field.count()` 和 `Field.sum(原列, { nullable: true })`。原列须为当前模型的非空普通整数列。响应数组的 `minItems` 和 `maxItems` 都设为 1。

在无入参的根查询中，用具名函数筛选，再以 `list()` 结束查询。不要加分组、排序或限量。编译器在 `totalQuery` 中保留筛选、计数、合计原列及返回位置。普通 `diff` 会报告筛选、合计来源或输出名称的变化。此类查询暂不生成客户端候选。

## 集合更新的前置状态

在更新的同一个 `where` 中，用 `&&` 连接完整主键、旧版本和一项原行状态比较。状态必须来自当前模型的非空布尔列，右侧用 `true` 或 `false` 字面量，比较符为 `===`。三项可以换序。状态不能替代主键或旧版本。

计划的 `precondition` 保留原列、比较值和源码位置。普通 `diff` 按实际字段身份和比较值报告变化。当前仅支持直接执行、不声明回执且只确认提交的根更新。带前置状态的更新暂不生成客户端候选。

## 读取一个父键下的完整集合

整组读取用一个必填的父主键确定范围。先按主键用 `.one()` 读取父对象，未命中时返回本操作声明的错误。父对象依次投影主键和 `Field.collectionVersion`。后者引用子表上划定范围的外键，返回独立的正 Int64 版本。父行的 `version` 只表示父行版本。

接着用同一个输入键筛选子表，按成员外键升序调用 `.list()`。两个外键指向同一父模型，在子表上按范围、成员的顺序组成无条件唯一键。每项只投影成员外键。响应数组允许为空，上限为 1 至 100 项。不能加 `.limit()` 截断结果，否则无法判断是否查全。

编译后的 `collectionQuery` 保留两处条件、两次读取以及返回对象和数组的来源。服务端还要核对完整范围授权、版本保护及实际条数。该操作暂不生成客户端候选。

## 保存一个父键下的完整集合

根命令接收父键、上次读到的集合版本、完整的目标数组和清空标记。四项都必填。版本必须为正，目标不能重复。清空时须同时提交空数组和为真的清空标记。读取和保存同时选用同一范围时，两边的成员上限必须一致。

排他锁只取请求中的父键，空数组也能确定要锁的组。先核对集合版本，再按成员外键升序读取原组。原组多出的成员按原主键和行版本删除，请求多出的成员按父键和目标外键新增。只改变顺序视为无变化。

`collectionSave` 分别保留输入无效、版本过期和无变化三处声明错误，以及删除和新增的来源。编译器还会检查同一装配中其他写入该表的入口。此命令暂不生成客户端候选。

## 按父资源加锁的集合删除

在模块的 `locks.ts` 中为 `lock` 声明永久身份，键引用同模块的父模型主键。根命令在 `locks` 中声明一个具名排他锁，从待删除数组的每个原项直接取必填外键。请求字段沿用当前模型的非空外键及原名。执行函数保留 `execute(input, locked)` 两个参数，删除仍按同一原项的主键和旧版本匹配。

根命令可以直接删除，也可以把原输入和 `locked` 中对应的已锁资源传给另一个模块的具名同步 Service。后一种写法只允许一次直接调用。调用方从提供模块的公开子路径具名导入输入合同、函数和锁。函数的第二个形参用 `Locked<typeof groupLock>` 标注，类型中的锁必须指向根命令使用的同一份声明。编译器会拒绝重新组装的输入、复制的锁参数和同形的另一把锁。

计划的 `action.lock` 分开记录锁定义、候选键映射和外键来源。两个外键即使指向相同的父主键，换用另一个也会改变保护范围。`diff` 按永久身份报告这个变化。对于当前应用选中的其他写操作，编译器按实际执行删除的模块和模型核对共同锁及外键角色。带锁删除不返回业务结果，不提供回执或客户端候选。

## 单独核对批量创建、删除和互斥更新

```sh
target/debug/nowui-compiler "$config" src/main.ts
```

这个应用选用 `@sample/inventory/api/writes` 的三个操作。原应用仍只选用列表、更新和分组查询。

- `create` 支持一层父项和一层子项。父项插入时可把固定文本前缀与本项生成键拼接。`flatMap` 保留原子项和它所属的父键。子项集合非空时执行一次集合插入，结果只交付按原父项绑定的键。禁止按同名字段、数组返回位置或重建对象推断归属。
- 输入路径由 `parent.items` 和 `child.items` 指明。两层数组共用 `maxTotalItems` 的 100 项预算。可选列仅在输入缺项时使用模型创建默认值。显式的 `false`、`0` 和 `null` 仍需按原值检查。
- `delete` 只接受同时包含主键与旧版本等值条件的删除链，不返回数据。跨项重复目标、权限、实际列组合、数据库回滚和恢复能力由运行时另验。创建计划中的 `recovery` 表示声明的要求。
- `variantCommand` 在根命令中按一个判别字段为整批选择一次集合更新。分支没有独立入口、回执或返回值。

### 按请求选择整批的更新列

`itemWebAdjust` 的请求只含 `source`。用 `Field.variant("sourceType", { quantity: QuantitySource, memo: MemoSource })` 声明两个具名请求类。每个类只接收一个 `items` 数组，项数为 1 至 100。行字段直接引用 `Item.fields` 中的原字段。

| `source.sourceType` | 每个 `source.items[i]` 的必填字段 | 更新列 |
| --- | --- | --- |
| `"quantity"` | `itemId`、`version`、`quantity` | `quantity` |
| `"memo"` | `itemId`、`version`、`memo` | `memo` 允许显式传入 `null` |

在 `execute(input)` 里直接用 `if (input.source.sourceType === "quantity")` 和 `else`。每支只允许一条 `db.update(Item, input.source.items)` 链，按同一项的主键和旧版本匹配，直接赋值一列。编译器会拒绝漏支、错源、额外语句、可省略的赋值和服务转调。普通增量更新仍按实际传入的列赋值。

计划中的 `execute` 指向判别条件。`branches` 先列条件命中的分支，再列另一支，各自保留声明键、执行点和更新计划。`diff` 按分支名比较输入路径、有效约束和实际字段身份。调换等价分支不会产生合同变化。分支下标只对当前构建有效。

互斥命令的离线候选只交付一个根操作。执行前的整批校验、所选分支的用途授权、提交身份和回滚由运行时另验。未知判别值不能落入 `else`。

## 按影响验证

独立工程检查需要外部验收工程。请先将环境变量 `NOWUI_PROJECT_DIR` 设为该工程的根目录并导出。工程需安装同版 SDK，包含这些检查使用的应用、模块和声明。公开仓库不附带该工程。

```sh
pnpm --filter @nowui/compiler run test
PATH="$PWD/target/debug:$PATH" node --test packages/compiler/checks/api.mjs
```

第一条核对源码分析和增量编辑。第二条读取实际的独立工程，修改仅发生在临时副本或内存中。它核对跨目录构建、合同变化、选用范围、版本条件和诊断，不连接数据库。
