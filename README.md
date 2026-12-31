# NowUI

NowUI 是一个面向开发者和 AI 的开源全栈框架，目标是让开发者用 TypeScript 编写 API，用 TSX 构建 Web 和原生应用。

**项目处于早期开发阶段。** 目前主要开发 API、编译器、Graph 和 Rust 服务端。Web 和 App 支持仍在规划中，暂不建议用于生产环境。

## 核心能力

- **API** 从模型字段推导请求和响应类型，支持关联查询与批量写入。
- **Compiler 与 Lint** 共用一套检查规则，把错误定位到源码并给出修改建议。
- **Graph** 帮助开发者和 AI 查找字段的定义和使用位置，并从执行记录追溯到源码。
- **Rust Server** 检查访问权限，在 PostgreSQL 中执行查询和事务。

## 项目文档

[基础工具](packages/core/README.md) · [API SDK](packages/api/README.md) · [编译器](packages/compiler/README.md) · [Graph 与 Lint](packages/graph/README.md) · [服务端](crates/server/README.md)

## 许可证

[Apache License 2.0](LICENSE)
