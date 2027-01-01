# NowUI Server 联调入口

服务只监听本机回环地址。装入编译器产出的 ApiPlan 后，服务在连接数据库前按共用 IR 重算内容摘要，核对计划中的 `buildId`，再与受信配置独立比对。操作、行范围和字段用途仍须由服务端授权。客户端不能提交计划、SQL 或授权范围。

## HTTP

- `POST /api/{operationId}`。路径参数为声明中 `@nowuiId` 的 UUID 字符串。请求头为 `Content-Type: application/json`、`Authorization: Bearer <token>`、`X-NowUI-Build: <编译产物标识>`。一次请求只调用一个操作。
- 请求体直接采用操作输入对象。主外键为小写带连字符的规范 UUID 字符串，`version` 与 `total` 为十进制字符串。页码从 1 开始，页长默认 20，最多 100。请求体最多 256 KiB，更新最多 100 项。未提供的列保持不变，显式 `null` 只写入可空列。
- 普通分页成功返回 200 和 `{"list":[...],"total":"3"}`，无输出的命令提交成功返回 204。服务端以 `X-NowUI-Trace` 响应头关联执行记录。
- 失败返回 JSON 对象，唯一字段为字符串 `code`。400 `INVALID_INPUT`，403 `FORBIDDEN`，409 `CONFLICT`、`BUILD_MISMATCH` 或操作声明的错误码，413 `LIMIT`，503 `DATABASE_UNVERIFIED`、`OVERLOADED` 或 `COMMIT_UNKNOWN`，500 `EXECUTION_FAILED`。提交未知时不得重发。
- 执行记录从服务进程标准输出按 JSON Lines 读取。每条包含 `buildId`、`operationId`、`traceId`、`outcome`、`inputCount`、`sqlCount`、`statements`。每条语句包含 `kind`（普通分页为 `page`，更新为 `update`，分组查询见下文）、`columns`（模型字段名数组）、`inputIndexes`（原项下标，从 0 开始）、`matchedIndexes`（已按键和版本核验的原项下标）。`outcome` 为 `read`、`committed`、`rolledBack`、`rejected`、`unknown` 或 `failed`。语句命中与事务提交分开判断。统计范围是已向驱动发起的顶层业务 SQL，不含事务控制，不推断库内访问和网络往返。
- 读语句另记 `conditionIndexes`。按这次构建和操作，普通页从 0 开始给 `filters` 编号，再按调用顺序展开每组 `exists[].conditions` 接着编号。省略可选筛选时不改变后续编号。每组存在条件都必须执行。分组页和按合计限量的查询对应各自的 `conditions`，下标从 0 开始。只有生成 SQL 时实际采用的条件才记下标，传入 `false` 仍会记录。空数组表示本次未使用声明条件，缺失此字段表示无法确认。不记录条件值和游标。
- 查询和命令结果均按最终 JSON 的 UTF-8 编码限制为 256 KiB，所有数组合计最多 1024 项。页长和每组预览声明上限分别为 100。父页、汇总和预览共用一个短只读事务，先用本页各组实际条数和预览上限计算展开量，超限时停止并返回 413 `LIMIT`。按行读取结果，编码超限也会失败，绝不截断。

## 展示可空关联

普通分页沿可空外键展示字段时，服务先核对两端的行范围、两端关联键的 `join` 和目标字段的 `read`。展示空值可能透露是否有关联，因此同一授权还须允许读取源外键。缺少任何一项都返回 403，不执行业务 SQL。响应只包含获准的投影字段。

统计和分页使用同一行范围。源外键为空时保留主行，关联字段返回 `null`。源外键非空时，只有键在目标行范围内的主行才参与统计和分页。明确给出空的目标范围时，只保留空外键行。

## 独立验收

运行时组为每轮准备一个以 `nu_` 开头的新空 PostgreSQL schema 和独立的受限配置文件。不同测试进程不可共享一组可写数据。验收工程提供以下两个不含凭据的 JSON 文件。

1. `seed.json` 是按模型名分组的数组对象。每行用模型字段名，提供所有业务字段和十进制字符串 `version`。禁止指定 `createdAt` 或 `updatedAt`。例如 `{"Group":[{"groupId":"20000000-0000-4000-8000-000000000001","groupName":"甲","treePath":"/g1","version":"1"}],"Item":[{"itemId":"10000000-0000-4000-8000-000000000001","groupId":"20000000-0000-4000-8000-000000000001","itemName":"甲一","quantity":1,"memo":null,"enabled":false,"adjustment":0,"reviewed":false,"version":"1"}]}`。只写合成数据。建议成功、冲突回滚和并发争用分别使用不同目标键。
2. `grants.json` 是按测试身份别名分组的操作授权。每个身份的值是授权数组。每项有 `operationId`、`rows`、`read`、`filter`、`order`、`join`、`aggregate`、`write`。操作用永久 UUID。行范围按模型列出主键，如 `{"Item":["10000000-0000-4000-8000-000000000001"],"Group":["20000000-0000-4000-8000-000000000001"]}`。其余六项为 `模型名.字段名` 字符串数组，缺项无权限。查询需要全部投影的 read、实际筛选的 filter、排序的 order 和关联两侧键的 join。更新需要主键和版本的 filter 及本项实际写入列的 write。不同权限路径不能拼接。

运行时组使用权限为 0600 的本机配置，字段为 `port`（HTTP，0 表示自动分配）、`database`（含 `port`、`name`、`user`、`password`、`schema`）、`buildId`、`tokens`（测试身份别名到独立随机 64 位十六进制字符串的映射）。配置只供本机服务使用。

```sh
cargo build -p nowui-server
target/debug/nowui-server init plan.json private.json seed.json
target/debug/nowui-server serve plan.json private.json grants.json
```

初始化在指定空 schema 中建表和写样本，失败整体回滚，不清表。服务将实际地址写到标准错误流。黑箱测试只需 `NOWUI_API_URL`（如 `http://127.0.0.1:端口`，不含路径）、`NOWUI_API_BUILD`、`NOWUI_API_TOKEN`。切换身份由验收运行器注入对应令牌，不通过 HTTP 自报身份。运行时组负责数据库和服务生命周期，测试工程无需访问数据库或持有数据库凭据。

分页偏移至多 100000 行，超过返回 413。版本从 1 开始。

## 命令结果

带结果的命令按同一构建的声明交付一个数组，容量须覆盖整批，最多 100 项。各写入组按主键核实 `RETURNING` 中的实际版本和写入值，再将所有命中关联回原项。结果使用数据库返回的键和版本，不依赖语句顺序或数据库返回顺序。

- 主子创建要求父主键的 `read`。按原父项顺序返回新键，保留原主键名。子项参与核验，不出现在结果中。
- 直接集合更新只支持按同一批完整主键读回目标模型的主键、新版本，并按主键升序交付。两列可用公开别名。除原项行范围、主键与版本的 `filter` 和实际列的 `write` 外，还需主键与版本的 `read` 和主键的 `order`。缺权时连币种预读也不执行。符合这些条件时复用已核实的返回值，不追加查询。

结果核对和编码在提交前完成。失败时整批回滚。提交得到确认后才返回 200 和结果，无输出的命令仍返回 204。互斥命令、服务转调和声明回执的更新不支持结果。当前不提供持久回执。

## PostgreSQL 准入

运行 `target/debug/nowui-server verify plan.json private.json` 做切换前检查。它在目标库使用只读、可重复读快照，只查计划中的模型和关联对象。标准输出为一条可交给 Graph 的 JSON。必要保护缺失或无法取得完整证据时退出码非零。该命令不修改数据库，也不会把现有表登记成可信基线。

- `init` 只在本轮新建表的事务里写入部署记录。表和列按永久身份映射，主外键、检查约束、唯一索引、触发器、权限和目标连接环境来自实际系统目录。
- `serve` 先核对启动条件，每轮结束两秒后开始下一轮复核。运行记录中的 `verificationId` 关联标准错误流的核对报告。报告含 `buildId`、`targetDigest`、`checkedAt`、`snapshot`、`blockedOperations` 和 `models`。模型分别说明 `newWritesProtected`、`existingRowsValidated` 和 `differences`。触发器修订变化或启动与切换时，还会按关联检查是否存在孤立引用。报告不含请求值、连接凭据、函数正文或触发器参数。
- 每轮检查使用一条独立连接。先对计划内表取得 `SHARE UPDATE EXCLUSIVE` 锁，再建立快照。业务查询和普通写入仍可并发。复核交接时先等待在途执行结束，再释放旧锁。连接失效、证据过期或保护条件变化时，相关请求返回 503 `DATABASE_UNVERIFIED`。业务 SQL 不扫描系统目录。
- 报告有效期为 4 秒。复核从等待本进程在途请求结束到取得新报告共限 6 秒。复核失败不恢复旧报告。保护中断后重查存量外键。任一物理连接核实目标摘要变更或连接环境不合格时，整池停止准入并关闭，不能自动改认新目标。
- 服务在获取业务连接后、执行各组写入前和交付读取结果前复查状态。根写入通过逐项核对与编码后，用原保护连接在 1 秒内确认核验事务的开始时间和快照，随后再次检查准入。确认失败不发送提交。回滚得到确认才记 `rolledBack`，提交发出后失去确认记 `unknown`，不得自动重发。
- 目前限单实例隔离验收。每个进程的池最多 5 条连接，其中业务并发上限为 4。另一实例的同类锁、并发建索引、普通 VACUUM 和 ANALYZE 都可能与保护锁互相等待。总连接预算须合计所有进程和维护、迁移及恢复预留。
- 保护确认与提交使用不同连接，两者之间仍可能断连。目标变化只能在被观察到后撤销。部署侧仍须隔离旧写节点，限制结构变更权限，协调维护、旧实例排空及重新核验。当前实现不能证明跨节点持续保护或双副本平稳交接。

**只读系统字段**

每个模型末尾依次为 `version`、`createdAt`、`updatedAt`，共用模型的 64 列上限。字段身份从模型永久身份派生。业务不能给系统列赋值，也不能把它们列入组合键或索引。两列时间均按来源字段逐列检查读取权限。业务写入不会自动取得读取权限。

`created_at` 和 `updated_at` 是非空 `timestamptz(6)`。建表时核对实际类型、非空要求和默认表达式，后续准入对照部署记录检查变化。新行两列均取 [PostgreSQL 的事务开始时间](https://www.postgresql.org/docs/19/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT) `CURRENT_TIMESTAMP(6)`，父项和子项在同一事务内取值相同。集合更新在每组原语句中递增版本并设置 `updated_at`，保留 `created_at`。回滚一并撤销。写入记录中的 `columns` 仍只列本项实际赋值的业务列。

时间统一按 UTC 六位微秒输出。事务时间不能证明提交次序或严格递增，并发写入仍按主键和旧版本匹配。旧表补列要先核实历史来源和回填规则，初始化不会替已有记录生成历史时间，也不执行在线迁移。

**唯一约束和普通索引**

`init` 在空验收空间内按声明顺序建无条件 `UNIQUE`、部分唯一索引和普通 B-tree 索引，行身份仍由一个主键确定。每组限本模型 1 到 [32 个键列](https://www.postgresql.org/docs/19/limits.html)，只接受非空持久字段，排除三个系统字段。同一条件下，主键、唯一约束和普通索引之间不允许完全同序的重复组。写入遇到唯一冲突时返回 409，不输出冲突值。

核验从 [约束](https://www.postgresql.org/docs/19/catalog-pg-constraint.html) 和 [支撑索引](https://www.postgresql.org/docs/19/catalog-pg-index.html) 读取实际键序、角色、覆盖范围、检查时点、有效性和默认比较规则。只把与部署表、列身份一致的有效键组映射回本模型字段 ID。主键单独核对，`INCLUDE` 列不计入键。

- `models[].unique` 和 `models[].indexes` 分别记录核实的无条件唯一约束和普通索引。外层为集合，内层按实际键序排列。字段缺失表示此类证据不完整，`[]` 表示已查且没有符合条件的组。
- 缺少必要唯一保护、额外的唯一限制或无法确认写入安全时，`differences` 说明阻断原因。普通索引不提供唯一保护。
- 单纯增减普通索引或改变键序时，`indexDifferences` 单列差异，未发现差异时省略。此类差异不改变写入保护、存量验证或操作准入。索引存在不说明查询选用它或成本已达标。

**条件唯一与瞬时时间**

条件唯一仅支持本模型可空字段的 `=== null`。数据库生成 `CREATE UNIQUE INDEX … WHERE … IS NULL`。核验按[索引对表和列的依赖](https://www.postgresql.org/docs/19/catalog-pg-depend.html)锁定实际条件列，并逐字核对 [PostgreSQL 反解的完整谓词](https://www.postgresql.org/docs/19/functions-info.html)。取反、附加条件和列身份不符都不能证明原条件仍生效。

`models[].partialUnique` 单独记录条件唯一组。每项的 `fields` 按键序列出永久字段 ID，`predicate.kind` 为 `isNull`，`predicate.fieldId` 是条件字段的永久 ID。缺失表示证据不足，`[]` 表示查过且没有相符类型的组。此处只能证明写入保护的覆盖范围。外键仍只引用主键，优化器是否采用索引需另验。

瞬时值使用 [`timestamptz(6)`](https://www.postgresql.org/docs/19/datatype-datetime.html)。输入只接受 `YYYY-MM-DDTHH:mm:ss.ffffffZ`，年份限 0001 到 9999。驱动以带时区的时间类型绑定，查询和写入回读统一按 UTC [输出六位微秒](https://www.postgresql.org/docs/19/functions-formatting.html)。可空字段才允许显式 `null`。创建时省略带空值默认的字段才使用默认值，更新时省略字段保留原值。

**日期、钟点和本地日期时间**

这三类值都按原日历含义传输，不接受时区偏移或 `Z`。筛选和批量写入绑定对应的 PostgreSQL 类型。查询和写入回读使用同一编码，钟点按[与午夜的差值](https://www.postgresql.org/docs/19/functions-datetime.html)输出六位微秒。

| 字段类型 | 传输形式 | 数据库列 |
| --- | --- | --- |
| `DateOnly` | `YYYY-MM-DD` | `date` |
| `TimeOnly` | `HH:mm:ss.ffffff` | `time(6) without time zone` |
| `LocalDateTime` | `YYYY-MM-DDTHH:mm:ss.ffffff` | `timestamp(6) without time zone` |

年份为 0001 到 9999。输入拒绝不存在的日期、24 点、闰秒、无限值和多余精度。库内检查限制日期范围并排除 24 点。空值和省略字段的处理沿用瞬时字段规则。

**请求字段的局部限制**

分页筛选、创建列和更新列可以在复用的文本、普通整数或布尔字段上使用 `.with(...)`。装入计划时按实际列核对字段身份与限制。文本的 `maxLength` 按 Unicode 标量值计数，整数的 `min` 和 `max` 包含端点。空区间、放宽原范围、用于主键或版本条件的限制都会阻止装入。数据库列、其他操作和响应仍采用原字段定义。

`.with({ nullable: false })` 只排除显式 `null`。末尾的 `.optional()` 决定能否省略。例如 `Item.fields.adjustment.with({ min: -4, max: 8, nullable: false }).optional()` 允许更新时不传该列，省略时不赋值、不使用创建默认值。传入的值超出本次限制时，整批在执行数据库语句前返回 400 `INVALID_INPUT`。

**普通整数和布尔值**

普通整数在 JSON 中使用安全整数字面量，范围为 −9007199254740991 至 9007199254740991。字段的 `min`、`max` 均包含端点，未声明的一侧采用安全边界。数据库用 `bigint` 和 `CHECK` 约束，布尔值用 `boolean`。参数、实际写入列和读取投影按原字段核对。整数拒绝小数、指数和数字字符串，布尔值只接受 `true` 或 `false`。当前不支持对可空整数或可空布尔字段排序、比较或求和。

创建省略已声明默认值的可选列时，由数据库填写默认值。显式 `0`、`false` 和 `null` 都是赋值，只有可空列允许 `null`。更新省略列保留原值。隔离验收的种子仍需逐列给出业务字段，不从创建默认值补列。准入对照部署时的实际列类型、可空性、默认表达式和检查约束。

**枚举和有符号长整数**

枚举键按解码后的字符串原样比较，区分大小写和 Unicode 序列。空键、含 U+0000 的键、重复键或空集合会阻止计划装入。空库初始化使用 PostgreSQL 的 [`C` 排序规则](https://www.postgresql.org/docs/19/collation.html)和 `CHECK` 约束。声明键排序后逐个引用，调换声明顺序不改变约束。请求值仍用绑定参数。投影别名只改变响应名称，授权与执行记录沿用源字段。声明的合法键不代表任何行已存入这些值，删除键之前还要核对存量、任务和消费者。

`Int64` 存为 `bigint`，支持 −9223372036854775808 到 9223372036854775807。传输用规范十进制字符串，拒绝 JSON 数字、正号、前导零、负零和越界值。可空列的 JSON `null` 对应 SQL NULL。读结果和写入逐项回读都保留十进制字符串。版本字段仍要求正数。

**精确小数与币种**

小数按声明的总位数和小数位数传输规范十进制字符串。总位数为 1 至 1000，小数位数从 0 到总位数。零位不带小数点，总位数与小数位数相等时允许 `0.x`。输入拒绝额外小数位、负零、正号、指数及特殊值。

为避免 [PostgreSQL 在检查前舍入](https://www.postgresql.org/docs/19/datatype-numeric.html)，数据库使用不预设精度的 `numeric`。`CHECK` 约束核对[实际小数位](https://www.postgresql.org/docs/19/functions-math.html)和绝对值上限，排除非有限值。隔离初始化把校验过的十进制原文作为文本数组参数绑定，在库内转为 `numeric[]`。投影按文本回读，始终保留末尾的零。

金额和币种可分别命名投影。装入计划时按所属模型、币种字段的永久身份和关联外键角色核对配对，执行时两列分别需要读取权限。币种只能是三个大写 ASCII 字母，该检查不证明代码已登记。小数和币种支持直接投影和集合更新，暂不用于创建、筛选、排序或汇总。收紧位数或换绑币种前须另核存量、在途写入及消费者。

**集合更新金额**

每项按实际赋值列检查 `write`，主键和旧版本需要 `filter`，受影响的原币种需要同一授权中的 `read`。整批先核对行范围和用途，缺权返回 403，业务 SQL 为 0。当前只支持非空关联金额。写入可空金额或改动它绑定的币种会阻止计划装入。独立小数没有该限制。

事务先用主键、旧版本两个数组一次读取所需原币种，[按主键顺序锁行](https://www.postgresql.org/docs/19/sql-select.html#SQL-FOR-UPDATE-SHARE)，按键和版本匹配回原项。缺少命中返回 409。各项按下表核对，整批通过后才按实际提交的列组合更新。省略的列不赋值，显式赋值即使数值相等也算已提交。运行时不读取旧金额，不做换汇。

| `state` | 本项提交和核对结果 |
| --- | --- |
| `retained` | 只提交金额，核对并保留原币种 |
| `same` | 提交的币种等于原币种，允许省略其他金额 |
| `changed` | 币种改变，已显式提交模型内共用它的全部金额 |
| `incomplete` | 币种改变但缺少共用金额。整批回滚并返回 400 |

首条 `currencyCheck` 计一次业务 SQL 和一次驱动调用，不计入 `groupCount`。核对 N 项绑定 2N 个元素。`matchedIndexes` 只证明键和版本命中。`currencyChecks` 按命中的原项和币种记录 `inputIndex`、`currencyFieldId`、按赋值顺序排列的本组 `columns` 和 `state`，不记字段值。实际读取零行时为 `[]`，缺失表示没有该项观测。未涉及关联金额或其币种的更新不加这次读取。

请求从进入服务到数据库准入只记录实际到达的位置。旧记录若既无状态也无报告编号，原因未知。状态、编号和放行结论互相矛盾时应报告证据冲突，不从 HTTP 状态码补推。

| `verificationStatus` | 采集位置 | 其他字段 |
| --- | --- | --- |
| `notReached` | 尚未尝试取得准入报告，例如身份无操作授权 | 不附编号和准入结论 |
| `unavailable` | 已进入准入，但等待超时、没有报告、已过期或保护连接失效 | 不附编号和准入结论 |
| `checked` | 已按有效报告核对本次操作 | 同时记录 `verificationId` 和布尔值 `verificationAllowed`。报告阻断操作时为 `false`。此处放行后仍可能因字段授权或输入错误拒绝 |

### 如何定位保护失效

请求观察到失效时记录 `protectionFailure`。原报告已放行后发生失效，保留入口的 `checked`、报告编号和 `verificationAllowed: true`，最终交付或提交依据 `outcome` 判断。进入准入时报告已不可用则记 `unavailable`，不附报告编号。没有失效字段也不能推断全程有效。

| 原因 | 观察位置 |
| --- | --- |
| `guardClosed`、`guardUnconfirmed` | 保护连接已关闭，或提交前无法确认原保护事务 |
| `expired`、`targetChanged` | 旧报告已过期，或发现连接目标或执行环境不符合要求 |
| `refreshTimeout`、`refreshFailed` | 复核超过时限，或未能完成核验 |

标准错误流的 `kind: "protectionInvalidated"` 事件单独保存。按 `buildId` 及非空的 `previousVerificationId` 关联旧报告，记录 `reason` 和 `observedAtUnixMs`。观察时间无法证明断连的精确时刻，缺失报告编号时不能据相邻记录补填。

## 单键、键集合与限量读取

以下操作共用原有 HTTP 入口。服务按本表主键检查行范围，逐列核对投影的 `read`、筛选的 `filter` 和排序的 `order`。按唯一组查询时，参与等值和判空的每个字段都要有筛选权限。权限不足返回 403，不执行业务 SQL。空集合也检查全部用途。响应只包含声明的结果字段，投影允许别名，执行记录的 `columns` 保留源字段名。

| 语句 `kind` | 输入和返回 | 记录 |
| --- | --- | --- |
| `one` | 传完整主键。记录不存在和超出行范围时处理相同。允许空结果时返回 `null`，要求命中时返回 409 和声明的错误码。多行按执行失败处理 | `inputCount` 为 1，实际查询的 `conditionIndexes` 为 `[0]`。成功时 `resultCount` 为 0 或 1 |
| `uniqueOne` | 传唯一组的全部非空外键，服务按计划附加适用的判空条件，核对目标库实际生效的唯一约束。未命中时与 `one` 一样，按声明返回 `null` 或 409。多行按执行失败处理 | `inputCount` 为 1，`conditionIndexes` 按声明键序从 0 编号，判空条件排在最后。成功时 `resultCount` 为 0 或 1 |
| `keySet` | 传主键数组，重复键不扩行。空集返回空数组，不发业务 SQL | `inputCount` 按去重前的键数统计，执行时 `conditionIndexes` 为 `[0]` |
| `uniqueSet` | 按完整复合键去重，再按同一下标绑定各列。一次查询返回获准行，逐行核对主键和完整复合键。空集核权后不发业务 SQL | `inputCount` 按去重前的项数统计。语句按唯一键声明顺序记录条件编号 |
| `limit` | 只接受 `{}`，按声明的稳定排序取前几行，数量上限由编译计划指定 | `inputCount` 为 1，`conditionIndexes` 为 `[]` |

键集和限量读取最多返回 100 行，按交付条数记录 `resultCount`，不计算总数。超过全局 100 项输入预算返回 413 `LIMIT`，预算内违反更严的数组长度声明返回 400 `INVALID_INPUT`。拒绝或失败时省略 `resultCount`。

主键或唯一组查询要求命中时，只有在权限检查通过、实际读取零行且最后一次准入复核通过后，才会记录 `declaredError` 并返回该错误码。缺少字段用途权限时返回 403。数据库保护失效时返回 503。两者都不会触发未命中错误。

## 可空列的排序

普通分页与有界列表使用 `NULLS LAST`。分页先按指定顺序选出当前页，再按同样的顺序返回这页记录。空值和其他并列值都由末尾的主键决定先后。即使排序列没有出现在结果中，仍须具备该列的 `order` 权限。

## 普通分页的筛选输入

缺少必填输入时返回 400。省略可选输入时跳过该条件，显式传入 `false` 或空字符串时仍参与筛选。允许传入 `null` 的等值条件会先检查该列的筛选权限，再用 `IS NULL` 匹配。此时语句记录条件编号，无需绑定参数。缺少筛选权限时返回 403，不执行查询。

## 普通分页的关联存在条件

一次 `whereExists` 中的所有条件必须由同一条可见子项满足。多次调用各自生成独立的 `EXISTS`，允许不同子项分别满足。计数和当前页使用同一条 SQL、同一组条件与参数，匹配多个子项也只计一个父项。必填筛选、可选筛选和所有存在条件合计最多 64 项。排序以父模型主键收尾。

授权需包含父、子两个模型的 `rows`、父主键和子外键的 `join`、子项参与判断字段的 `filter`，以及公开投影的 `read` 和排序字段的 `order`。不交付子项字段。缺少任一必要用途时返回 403，业务 SQL 为 0。只用于判断存在的子表也参与数据库准入核对。

## 分组游标查询

沿用同一 HTTP 入口、编译版本和身份令牌。首屏可传 `{}` 或 `{"pageSize":1}`，后续请求把上一页非空的 `next` 原样作为 `cursor`。游标只在本次服务、同一构建、操作和授权下有效。跨身份、篡改或失效的游标按 400 `INVALID_INPUT` 拒绝。主列表通过 `next` 为 `null` 判断结束。每行的 `hasMore` 只反映本组预览是否完整。计数与整数合计按十进制字符串返回。各次翻页重新检查权限，每一页的读取共用一个只读快照。

示例的 `grants.json` 为这个独立操作提供以下用途。未授予的用途默认拒绝。

| 用途 | 需要的字段或范围 |
| --- | --- |
| `rows` | `Group` 和 `Item` 各自的可见主键列表 |
| `read` | `Group.groupId`、`Group.groupName`、`Item.itemId`、`Item.itemName`、`Item.quantity` |
| `join` | `Group.groupId`、`Item.groupId` |
| `filter` | `Item.enabled`、`Item.quantity` |
| `order` | `Group.groupId`、`Item.quantity`、`Item.itemId` |
| `aggregate` | `Item.groupId`、`Item.quantity` |

服务记录的 `inputCount` 为 1。空父页只执行 `parentPage`，非空时再执行 `groupTotals` 和 `groupPreview`，按实际顺序写入 `statements[].kind`。三者的 `columns` 分别按声明给出父页投影的源字段名、分组键和求和源字段名、预览投影的源字段名。读操作的两个原项下标数组均为空。缺失应有的汇总或预览时按计划声明的错误返回 409，禁止补零。

## 按合计取前几组

请求体只能是 `{}`。数据库先对当前模型的获准行应用必需条件，再按非空外键分组。每组返回键、条数和普通整数合计。按同一合计的数值降序排列，空值排在最后，并列时分组键升序。数据库按计划限制为 1 至 100 组。没有入选行就返回空数组。

条数统计组内所有入选行。合计忽略空值，整组该列都为空时保留该组并返回 `null`，正负数相抵时返回 `"0"`。条数和有值的合计按 Int64 十进制字符串交付，合计超出范围时返回 413 `LIMIT`。合计来源需要独立的 `aggregate` 和 `order` 权限。

在条目示例中，`rows.Item` 决定可贡献的明细，`read` 需要 `Item.groupId`，`filter` 需要 `Item.enabled` 和 `Item.quantity`，`aggregate` 与 `order` 都需要 `Item.groupId` 和 `Item.quantity`。只使用授权明细的外键值，不读取父表字段。缺少任一必要用途返回 403，业务 SQL 为 0。

对普通整数列取最小值和最大值时，数据库在同一条语句中使用相同的获准行和筛选条件。只用于极值的列需要 `aggregate` 权限。极值计算忽略空值，整组该列均为空时返回显式 `null`。零和负数正常参与计算。计数仍包含该列为空的入选行。

成功时记录一条 `aggregate` 语句。`columns` 先列分组键和求和源字段，再按投影顺序为每个极值记录一次来源列。`resultCount` 只统计实际交付组数，不推算限量前组数或扫描行数。独立采样可指定 `aggregate` 阶段。

## 无分组总计

请求体为 `{}`。Server 先核对操作、行范围、每个条件列的 `filter` 权限和合计列的 `aggregate` 权限。缺少任一项返回 403，不执行 SQL。明确授权的空范围与筛选后没有入选行都返回一行，计数为 `"0"`，合计为 `null`。

数据库在同一条语句中完成筛选、计数和求和。原列为非空普通整数，有入选行时合计一定有值，相抵为零时返回 `"0"`。计数和有值的合计均按 Int64 十进制字符串传输。合计超出范围时返回 413 `LIMIT`。执行记录中的语句类型为 `total`，`columns` 只列合计原列。

## 如何核对执行成本

按同一构建、操作和 `traceId` 对照客户端与 Server。字段缺失表示没有该项观测，不补零。原始参数、SQL、数据库错误正文和身份凭据不进入记录。

| 位置 | 口径 |
| --- | --- |
| `driverCallCount` | 实际发起的业务查询或更新驱动调用次数。独立于顶层语句数 `sqlCount`。两者均不含连接管理、准入和事务控制 |
| `protectionCheckCount` | 本次根操作发起的提交前保护确认次数。读请求和确认前因冲突回滚为 0，发起后即使超时也计 1。与业务语句分开统计，不含池管理、周期复核、事务控制，也不能据此推算网络往返。旧记录缺失时未知 |
| `groupCount` | 分组查询取本页父键数，排除翻页多读的一项。更新取授权后实际形成的列组合数，中途冲突时可能有尚未执行的组。普通分页省略 |
| `resultCheck` | 仅完成命令结果核验时记录 `passed` 或 `failed`。未执行核验时省略，旧记录缺失不能推断原因。核验通过后仍可能在保护确认或提交时失败 |
| `resultCount` | 读取结果的条数或已确认提交的命令结果条数。无返回值的已提交命令为 0。失败省略 |
| `responseBytes` | HTTP 层构造的响应体字节数，包含错误正文，204 为 0。不含头部，不证明送达 |
| `statements[].parameterCount` | 传给本条语句的参数槽数。一个数组只占一槽，同一占位符重复引用只算一次 |
| `statements[].bindingElementCount` | 标量各计一次，数组按实际长度计，空数组为 0，数组内的空值也计入。包括授权、投影名称、条件、分页和写入用到的所有绑定 |
| `statements[].rowCount` | 驱动完整返回的行数。包括普通空页的总数行、游标预读行或更新回读行。流中断时省略。提交结果另查 `outcome` |

普通页可对照不带筛选与同时传两项筛选的请求。分组页可对照首屏、页长为 1 和空页，分别核对父页、合计和预览。异构更新按每项实际写入的列组合区分。100 个不同目标中，60 项只改数量、30 项只清备注、10 项改两列，若全批获准且每组一条语句足够，每组还要绑定主键和旧版本。预期 3 组、10 个数组槽，共 `60 × 3 + 30 × 3 + 10 × 4 = 310` 个元素。应按实际列名和原项下标逐组验证，不能假定执行顺序。

当前记录不能确认数据库内部追加语句、扫描量、物理网络往返和实际送达字节。计划节点的循环次数也不代表驱动调用次数。

### 独立采样

只在已授权的隔离样本上单独运行，先停止同一 schema 的临时 Server，避免争用准入锁。身份必须在受限配置里，操作必须由应用选用且该身份获准。标准输入为一份合成请求 JSON。命令不接收 SQL，也没有 HTTP 采样开关。

```sh
target/debug/nowui-server explain plan.json private.json grants.json "$identity" "$operationId" "$stage" < sample.json
```

- `page`、`parentPage`、`groupTotals`、`groupPreview` 分别采样普通页、首屏父页、汇总和预览。每次只分析目标阶段。汇总和预览在同一只读快照先取得真实页内键，预览还先核对实际展开量。空页没有后续阶段。
- `aggregate` 采样按合计排序的前几组，`total` 采样无分组总计。两者都直接分析聚合语句，无需先读取分组键。
- `update` 复用批量更新的授权、分组和绑定。涉及金额时先列出 `currencyCheck` 估算，再列出各组更新估算。两者都不执行，不能据此推断命中、币种状态或提交。所有采样在只读事务中进行，最后回滚。正常请求不触发采样。
- 标准错误流给出本次准入报告。标准输出为独立的 `kind: "explain"` 样本，含 `sampleId`、构建、操作和核验编号、`inputCount`、`analyzed`、准备读取 `preparation` 和 `plans`。每个计划含语句元数据 `statement` 和提取后的节点树 `root`。节点只保留已知枚举和必要数值，省略对象名、排序键、条件正文和原计划。

独立采样按 `sampleId` 核对。准备读取的顶层语句数和驱动调用数分别为 `preparationSqlCount` 和 `preparationDriverCallCount`，目标采样的两项分别为 `explainSqlCount` 和 `explainDriverCallCount`。采样只返回计划，目标语句的实际输出行数看已执行计划的 `Actual Rows`，同时核对 `Actual Loops`。没有实际执行时保留未知。以下是非空分组首屏的三次独立采样。

| 目标 | `preparation` 中的读取顺序 | `EXPLAIN ANALYZE` 目标数 |
| --- | --- | ---: |
| `parentPage` | 无 | 1 |
| `groupTotals` | `parentPage` | 1 |
| `groupPreview` | `parentPage`、`groupTotals` | 1 |

真实请求按 `traceId` 单独核对，以上准备和采样成本不并入请求。响应字节只按 HTTP 层构造的完整响应体统计，不分摊到各阶段。采样和请求均不能据此确定网络往返次数。

普通排序节点保留 `Sort Method`、`Sort Space Type`（`Memory` 或 `Disk`）和 `Sort Space Used`。增量排序按 `Full-sort Groups` 和 `Pre-sorted Groups` 分列组数、方法和各自的内存或磁盘平均、峰值用量。空间单位沿用 [PostgreSQL 的 kB](https://github.com/postgres/postgres/blob/REL_19_STABLE/src/backend/commands/explain.c#L2955-L3122)。未识别的排序方法标为 `Other`，没有观测的统计项不补零。临时块读写另看 `Temp Read Blocks` 和 `Temp Written Blocks`，不能把父子节点的累计值相加。

## 跨模块同步调用

只把应用选中的根操作登记为路由。服务函数的身份和位置由同一构建的 `serviceCalls` 提供。函数标识没有独立路由，直接请求返回 403 且无操作追踪号。读取和集合更新都按根操作核对权限。跨模块计划中的目标模型须属于服务提供方，不能借同名模型换用调用方的授权。

集合更新按根操作配置 `rows`、主键与旧版本的 `filter`、各项实际赋值列的 `write`。整批先核权再按列组合写入，所有组共用一个事务。缺少任一用途时返回 403，业务 SQL 为 0。只匹配部分原项时，核对 `matchedIndexes` 和最终 `rolledBack`。同键同版本竞争时只允许一次成功，独立查询核对胜出值和单次版本增长。

编译计划中 `recovery: null` 表示普通集合更新。`"receipt"` 仅表示声明了回执要求。当前只供隔离联调，两者均未提供持久化回执或跨请求去重。提交未知时停止并保留原追踪号，不能自动重发或据此扩大客户端交付。

## 带前置状态的集合更新

除主键和旧版本外，原行状态列也需要 `filter` 权限。缺少权限时返回 403，不执行 SQL。仅用于判断状态的列不进入 `SET`，也不要求该列的写权限。

每组更新在同一条 `UPDATE` 中匹配主键、旧版本和原行状态。状态值每条语句只绑定一次。有任一项未命中时整批回滚，返回 409 `CONFLICT`。若涉及共用币种，锁取原币种时也核对状态，未命中的行不参与换币判断。

带状态条件的 `currencyCheck` 和 `update` 语句各自记录 `conditionIndexes: [0]`。按 `inputIndexes` 和 `matchedIndexes` 核对原项，再看事务结果。

## 互斥输入的集合更新

同一根命令用一个判别字段选择整批输入。当前支持两个具名分支，使用相同的数组路径，分别更新同一模型的一列。分支没有独立路由、授权或事务。每项都要提供主键、旧版本和本支的赋值。普通增量更新仍可省略不修改的列。

例如 `itemWebAdjust` 的 `source.sourceType` 选择 `quantity` 或 `memo`。每个 `source.items[i]` 都要提供 `itemId`、`version` 和所选列。`memo` 必填，允许显式传入 `null`。未知判别值、混入另一支字段、漏项、重复目标和多余键均返回 400。按根操作检查行范围、主键与旧版本的筛选权限，以及本支的写权限。缺权返回 403。上述拒绝均不发业务 SQL。

执行记录只在识别分支后写入 `branchIndex`，从 0 开始指向同版操作的 `branches`。已定位到具体错误项时，`invalidInputIndex` 指向本支原数组的下标。权限拒绝、版本冲突和整组错误不推断错项。`inputIndexes`、`matchedIndexes` 同样使用原数组下标。记录不含判别值或业务行值。独立更新采样只估算已选分支的 SQL。

## 集合删除的父资源锁

在绑定构建、写库和目标 schema 的受限配置中，用 `deleteLocks` 单独核准每个带锁操作。每项包含 `operationId`、`lockId`、`mode`、`modelId`、`foreignKeyId`、`parentModelId` 和 `parentKeyId`。模式只允许 `exclusive`。角色不符、缺项、重复、多余或同模型还有未受保护的已选写入口时，阻止装载。

每个根操作独立批准。跨包同步调用还须在该条批准中写明 `serviceId` 和 `providerModuleId`，对应实际执行删除的函数及其所属模块。直接删除省略这两项。同一把锁可以由两个入口共同使用，服务沿用发起调用的根事务和授权。

同一授权须覆盖两表的行范围、子表删除、子表主键和旧版本的筛选，以及外键和父主键两端的筛选与关联。执行器在同一 `READ COMMITTED` 事务内分三步完成。

1. `lockCheck` 按原项核对主键、旧版本与候选外键。全部匹配后才申请锁。
2. `lockAcquire` 对父键去重，按父主键升序锁定对应资源行。`resourceInputIndexes` 按资源首次出现的次序列出原项，`acquiredResourceIndexes` 记录实际取得的资源下标。
3. `delete` 在获得全部锁后用一条新语句再次同时匹配主键、旧版本和真实外键。漏掉任何一项都要整批回滚。

父行锁保护本次事务。要在两次请求间识别成员变化，还须核对集合版本。

## 集合版本与整组读取

受信配置中的 `collectionVersion` 用 `moduleId`、`modelId`、`foreignKeyId`、`parentModelId`、`parentKeyId` 指定一条关系。两个外键即使指向同一父表，也各有不同的范围。服务核对已选写入口和各自的锁批准。

启用这一项时，只有 `init` 在种子文件后另接一个受限的数据库所有者配置文件，其内容与 `database` 对象同形。所有者与执行账号必须不同，连接同一个库和同一个新空 schema。所有者连接只用于初始化。日常执行账号不能直接修改集合版本。

空组也有独立版本，首次建立时为 1。每条成员变更语句在同一事务内对每个受影响的来源组推进一次版本。迁移同时推进旧组和新组，回滚也会撤销版本变化。若触发器曾停用，即使重新启用也须重新证明期间的完整性。

一次整组读取需要同一份授权同时满足以下条件。

- `collection.foreignKeyId` 与范围外键一致，父键同时在 `collection.parentKeys` 和父表的 `rows` 中。不能附加子表的局部主键白名单。
- 父主键和成员外键有 `read`，父主键和范围外键各有 `filter` 与 `join`，成员外键有 `order`。
- 子表有 `create` 与 `delete`，两个外键都有 `write`。这些权限用于确认整组编辑资格，读取本身不写入。

服务用一条 SQL 读取父键、集合版本和有序成员。已有父项没有成员时返回空数组。父项不存在时返回本操作声明的错误，父项存在却缺少版本时按保护失效处理。多取一项只用于发现超限，超限返回 413，不交付部分成员。

## 整组保存

选用保存命令时，受信配置还须在 `collectionVersion.save` 中给出根操作 `operationId`、锁 `lockId` 和成员外键 `memberFieldId`。已有的删除入口各自保留独立批准。

保存沿用整组读取的资格检查，另要求子表主键和行版本各有 `read` 与 `filter`。新增成员还要核对成员外键的 `join` 和新增目标的行权限。全部新增目标通过后才开始删除。

服务依次锁定父行和集合版本。父行不存在或版本不符时返回同一个声明错误。版本一致后，用新语句读取完整原组。超过上限时拒绝整次保存。只改顺序时返回无变化错误，不执行增删。

删除和新增各自按非空差集执行一条语句，共用同一事务。保留的成员沿用原主键和行版本。两条语句都执行时，集合版本推进两次。成功返回 204，继续编辑前应重新读取集合及其版本。

## 主子创建和按版本删除

独立写入应用也只使用原有 `POST /api/{operationId}`，一次操作一个授权。以下约定限隔离联调，尚未提供跨进程回执核对能力。提交结果未知时不能重发，也不能据此发布承诺恢复的应用。

- 创建示例传 `{"groups":[{"name":"同名","items":[{"name":"甲","quantity":0}]},{"name":"同名","items":[]}]}`。父子合计最多 100 项，子数组必传，可为空。成功返回 200，`groups` 数组按输入父项顺序各含一个 `groupId`。同名父项仍分配不同主键。
- 创建操作的授权需要 `rows: {}`、`create: ["Group","Item"]`、`read: ["Group.groupId"]`、`join: ["Group.groupId","Item.groupId"]`。`write` 需要 `Group.groupName`、`Group.treePath`、`Item.groupId`、`Item.itemName`、`Item.quantity` 及实际提供的 `Item.enabled`、`Item.memo`、`Item.adjustment`、`Item.reviewed`。生成的主键和版本不能由输入赋值。
- 删除示例的 `items` 数组逐项提供 `itemId` 和旧 `version`。操作授权需要 `delete: ["Item"]`、`rows.Item` 中的获准主键以及 `filter: ["Item.itemId","Item.version"]`。成功返回 204，重复目标拒绝，漏匹配时整批回滚。
- 创建的 `inputCount` 为父子合计。`inputPaths` 先列出每个父项 `[i]`，再按父项和子项输入顺序列出 `[i,j]`。上例为 `[[0],[1],[0,0]]`。语句的 `inputIndexes` 和 `matchedIndexes` 都指向这张表，不记录实际键。删除直接按原项下标记录。
- `insertParent` 和 `insertChild` 的 `columns` 依次为生成的主键、路径或外键、按声明顺序实际赋值的字段。缺项留给创建默认值，显式空值、零和假值参与对应列写入。分组数为父子合计的实际列组合数。创建结果数为交付的父键数。普通 `delete` 的列依次为主键和版本，带父资源锁的删除还会核对原外键。
