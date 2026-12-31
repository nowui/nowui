# NowUI

用 TypeScript 和 TSX 声明 API、Web 和 App。编译器检查声明，生成供运行时执行的中间表示。Graph 让开发者和 AI 能从诊断或执行结果追溯到源码。

本仓库中的 NowUI 框架采用 [Apache License 2.0（Apache-2.0）](LICENSE)。

## 开发约定

- 先让初次接触项目的工程师读懂代码。同一件事只提供一种公开写法。
- 编译器、Lint 和 Graph 共用语义分析结果。诊断应指出出错的位置和原因。
- 批量操作要限制输入规模、并发量和内存占用。按改动影响验证行为和成本。
- 框架内验证实现细节，独立工程 `nowui-test` 从公开包入口验证使用体验。

## 从哪一层开始读

1. [基础值](packages/core/README.md)处理精确数和日期时间。[API SDK](packages/api/README.md)让 TypeScript 从字段声明推导查询和更新的输入输出。
2. [TypeScript 前端](packages/compiler/src/api/frontend.ts)解析入口和符号。[Rust 编译器](crates/compiler/src/lib.rs)校验字段来源和读写规则，生成[执行计划](crates/ir/src/lib.rs)。
3. [Server](crates/server/README.md)按操作身份检查权限。[运行时](crates/runtime/src/api/mod.rs)在预算内执行查询或事务，记录每条语句对应的原始输入。
4. [Lint 和 Graph](packages/graph/README.md)复用编译器的判断。要核对一次请求，先用响应中的追踪号找到执行记录，再对照同一构建的计划查回源码。

## 构建 TypeScript 工作区

使用 Node.js 24.22.0 和 pnpm 12.14.0。在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

构建按工作区依赖顺序生成各包的 `dist/`，包含 ESM 代码和类型声明。若要同时构建和测试，安装后直接执行 `pnpm test` 即可。只构建编译器可用 `pnpm --filter @nowui/compiler run build`。TypeScript 7.1.2 和 Node 类型声明由工作区锁定。

包之间从公开入口导入。Graph 通过 `import type { SourceFacts } from "@nowui/compiler"` 读取声明和逐次引用。源码路径相对项目根目录，偏移按 UTF-16 码元计算，左闭右开。引用目标仅在同一份快照内有效。

## 构建 Rust 编译器和 Server

使用 `rust-toolchain.toml` 指定的工具链，在仓库根目录构建。编译器调用上一步生成的 TypeScript 前端。

```sh
cargo build --workspace --locked
cargo test --workspace --locked
export PATH="$PWD/target/debug:$PATH"
```

编译器和服务分别位于 `target/debug/nowui-compiler` 和 `target/debug/nowui-server`。工作区测试无需数据库。真实读写验收使用独立的 PostgreSQL 环境、合成数据和仅服务端可读的授权配置。当前服务仅供回环地址联调。

在这个终端中，编辑器检查和 Lint 都能找到刚构建的 Rust 命令。Rust 命令会从工具所在目录加载同版的 TypeScript 前端。要在另一台同平台机器使用，请按[独立工具安装说明](packages/compiler/README.md#安装到独立工具目录)同时安装这两部分。

## 从独立应用核对一个 API

先按相邻仓库 `nowui-test` 的 README 安装它锁定的两个公开包。以条目查询 `itemWebList` 为例，依次检查以下问题。

1. **谁选用了查询？** 从应用的 `src/main.ts` 找到操作集合，再从模块的公开入口找到查询声明。停用示例导入了同一个集合，但选用列表为空。
2. **哪些字段会被读取？** 按[编译器说明](packages/compiler/README.md)编译两个应用。检查计划中的 `assembly.groups` 和 `operations`。选用后才能从操作查到返回字段、筛选条件和排序。两版计划的差异可以用 `nowui-compiler diff` 查看。
3. **这次请求实际做了什么？** 按[服务说明](crates/server/README.md)在隔离环境运行，用[Graph](packages/graph/README.md)核对同一构建的操作、追踪号和数据库执行记录。缺少记录时只能确认声明和计划。

服务当前用于开发验收。命令的 `recovery: "receipt"` 声明保留在计划中，跨进程核对原提交的能力尚未交付。提交结果未知时停止重发。数据库结构保护目前只验证了单实例。

## 使用编译器分析源码

在工作区根目录构建后，以下命令分析包内示例，并提交一次仅在内存生效的编辑。

```sh
pnpm --filter @nowui/compiler exec node --input-type=module - <<'JS'
import { Compiler } from "@nowui/compiler"

await using compiler = new Compiler({ tsconfig: "fixtures/tsconfig.json", entry: "main.ts" })
const first = await compiler.analyze({ revision: "first" })
console.log(first.facts.references)
const second = await compiler.analyze({
  revision: "second",
  edits: [{ file: "source.ts", text: "export const input = 'text'" }]
})
console.log(second.diagnostics)
JS
```

会话沿入口解析依赖，标准库和外部包参与类型检查，源码引用索引只覆盖工程源码。导入和重导出按本地别名记录一次，使用处指向实际声明。诊断与引用来自同一份 TypeScript 快照，分析不会执行用户源码。

入口与编辑路径相对 `tsconfig` 所在目录。每次依次提交相对上一版的变化，`text: null` 表示删除。调用方提供唯一版本，每个版本名最多 256 个 UTF-16 码元，每个会话最多发布 4096 版。达到上限或工具、配置、依赖变化时，关闭旧会话，使用新配置与全部有效草稿新建会话。使用 `await using` 会自动释放资源。
