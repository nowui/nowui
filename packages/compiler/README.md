# 编译 API 工程

在框架根目录执行。示例假定相邻的 `nowui-test` 已按它的 README 安装同版 SDK。

```sh
pnpm install --frozen-lockfile
pnpm --filter @nowui/compiler run build
cargo build --locked -p nowui-compiler
target/debug/nowui-compiler ../nowui-test/tsconfig.json src/main.ts > target/enabled.json
target/debug/nowui-compiler ../nowui-test/apps/disabled/tsconfig.json src/main.ts > target/disabled.json
target/debug/nowui-compiler diff target/enabled.json target/disabled.json
```

编译成功时标准输出为一份 `ApiPlan`。失败时退出码非零，诊断写到标准错误。保存候选版本时请使用新路径，确认成功后再交付。Node 只执行框架自己的前端，业务代码只参与官方 TypeScript 绑定和检查。

## 如何核对结果

- 从工程根部的 `src/main.ts` 默认导出一次 `application({ operations: [...] })`。模块用 `api.operations([操作])` 具名导出集合，调用方通过直接依赖和 `exports` 公开子路径使用它。包在 `package.json` 中声明 `nowui.id`。应用、操作、模型和持久字段在声明旁写 `@nowuiId` UUIDv4，复制声明需要新身份。
- `assembly.imports` 记录实际模块路径。`assembly.groups` 记录集合定义、成员和选用位置。`selectedAt` 为 `null` 表示只看到声明。`operations` 与 `models` 只交付选中的操作和所需模型。实际权限和执行情况须由服务端另行核验。
- 路径相对应用配置目录。`revision` 覆盖编译选项、源码、模块元数据与 SDK 类型声明。`buildId` 是清空该字段后用 Rust 按结构定义顺序紧凑序列化整个计划所得的 SHA-256 十六进制摘要。该值用于核对内容，不能认证发布者。
- `diff` 先核对两份计划与各自的标识。`changes` 按永久身份比较，保留变化项、前后值、源码位置和受影响的 `operationIds`。`presence` 只说明两版中是否可见。仅凭缺失不能决定删除数据、解除权限或迁移旧意图。需要结合提供方和消费方发布记录复核。
- `Compiler.analyze()` 对 API 入口的内存草稿运行与正式编译共用的检查。`NUI1001` 定位不受支持的声明、绑定或表达式，`NUI2001` 定位 Rust 校验出的身份、装配或数据语义问题。先修复当前阻断项，再检查后续问题。Rust 调试产物使用工作区 `target/debug` 或 `CARGO_TARGET_DIR` 指定的目标目录。

## 按影响验证

```sh
pnpm --filter @nowui/compiler run test
NOWUI_TEST=../nowui-test node --test packages/compiler/checks/api.mjs
```

第一条核对源码分析和增量编辑。第二条读取实际的独立工程，修改仅发生在临时副本或内存中。它核对跨目录构建、合同变化、选用范围、版本条件和诊断，不连接数据库。
