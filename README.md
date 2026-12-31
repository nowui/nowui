# NowUI

用 TypeScript 和 TSX 声明 API、Web 和 App。编译器检查声明，生成供运行时执行的中间表示。Graph 让开发者和 AI 能从诊断或执行结果追溯到源码。

## 开发约定

- 先让初次接触项目的工程师读懂代码。同一件事只提供一种公开写法。
- 编译器、Lint 和 Graph 共用语义分析结果。诊断应指出出错的位置和原因。
- 批量操作要限制输入规模、并发量和内存占用。按改动影响验证行为和成本。
- 框架内验证实现细节，独立工程 `nowui-test` 从公开包入口验证使用体验。

## 构建 TypeScript 工作区

使用 Node.js 24.22.0 和 pnpm 12.14.0。在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

构建按工作区依赖顺序生成各包的 `dist/`，包含 ESM 代码和类型声明。若要同时构建和测试，安装后直接执行 `pnpm test` 即可。只构建编译器可用 `pnpm --filter @nowui/compiler run build`。TypeScript 7.1.2 和 Node 类型声明由工作区锁定。

包之间从公开入口导入。Graph 通过 `import type { SourceFacts } from "@nowui/compiler"` 读取声明和逐次引用。源码路径相对项目根目录，偏移按 UTF-16 码元计算，左闭右开。引用目标仅在同一份快照内有效。
