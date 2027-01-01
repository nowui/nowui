import assert from "node:assert/strict"
import test from "node:test"
import { description } from "../dist/description.js"

test("公开说明按操作区分必填、可空与声明错误，不复制来源身份", () => {
  const fields = [{ name: "id", kind: "uuid", nullable: false }]
  const filter = { name: "text", kind: "text", optional: true, nullable: true, maxLength: 12 }
  const page = {
    kind: "page", minPageIndex: 1, defaultPageIndex: 1, maxPageIndex: Number.MAX_SAFE_INTEGER,
    minPageSize: 1, defaultPageSize: 4, maxPageSize: 8, maxOffset: 32, fields: [filter]
  }
  const required = {
    name: "lookup", operationId: "first", kind: "query", input: { kind: "uuid", name: "id" },
    output: { kind: "object", name: "value", fields }, errors: ["FORBIDDEN", "ABSENT"], declaredError: "ABSENT"
  }
  const list = {
    name: "page", operationId: "second", kind: "query", input: page, errors: ["FORBIDDEN"],
    output: { kind: "page", name: "list", fields, maxItems: 8, total: { name: "total", kind: "int64", nullable: false, min: "0" } }
  }
  const view = description({ context: { candidateId: "current", buildId: "build" }, operations: [required, list] })
  assert.deepEqual(view, {
    formatVersion: 1, candidateId: "current", maxRequestBytes: 262144, maxResponseBytes: 262144,
    operations: [
      {
        name: "lookup", kind: "query", input: { kind: "uuid", name: "id", optional: false, nullable: false },
        output: required.output, errors: ["FORBIDDEN"], declaredError: "ABSENT"
      },
      {
        name: "page", kind: "query", output: list.output, errors: ["FORBIDDEN"],
        input: { kind: "page", maxOffset: 32, fields: [
          { name: "pageIndex", kind: "integer", optional: true, nullable: false, min: 1, max: Number.MAX_SAFE_INTEGER, default: 1 },
          { name: "pageSize", kind: "integer", optional: true, nullable: false, min: 1, max: 8, default: 4 },
          filter
        ] }
      }
    ]
  })
})

test("普通更新逐项说明至少一列，互斥更新只保留各分支适用字段", () => {
  const keys = [
    { name: "id", kind: "uuid", optional: false, nullable: false },
    { name: "version", kind: "version", optional: false, nullable: false }
  ]
  const values = [
    { name: "flag", kind: "boolean", nullable: false },
    { name: "text", kind: "text", nullable: true, maxLength: 8 }
  ]
  const batch = fields => ({ kind: "batchUpdate", name: "rows", minItems: 1, maxItems: 5, fields: [...keys, ...fields] })
  const direct = batch(values.map(field => ({ ...field, optional: true })))
  const branches = values.map(field => ({ name: field.name, input: batch([{ ...field, optional: false }]) }))
  const variant = { kind: "variantUpdate", name: "choice", tag: "type", branches }
  const operations = [direct, variant].map(input => ({ name: input.name, kind: "command", input, output: { kind: "void" }, errors: [] }))
  const [update, choice] = description({ context: { candidateId: "current" }, operations }).operations
  const array = { optional: false, nullable: false, uniqueBy: "id", maxColumnGroups: 16 }
  assert.deepEqual(update.input, { ...direct, ...array, atLeastOneOf: ["flag", "text"] })
  assert.deepEqual(choice.input, {
    ...variant, optional: false, nullable: false,
    branches: branches.map(({ name, input }) => ({ name, input: { ...input, ...array } }))
  })
})

test("创建只在外层说明父子共享的列组合上限，删除没有该上限", () => {
  const field = { name: "value", kind: "boolean", nullable: false, optional: false }
  const rows = { name: "rows", minItems: 1, maxItems: 10, fields: [field] }
  const child = { ...rows, name: "entries", minItems: 0 }
  const create = { kind: "batchCreate", ...rows, maxTotalItems: 10, child }
  const remove = { kind: "batchDelete", ...rows, fields: [
    { name: "id", kind: "uuid", nullable: false, optional: false },
    { name: "version", kind: "version", nullable: false, optional: false }
  ] }
  const operations = [create, remove].map(input => ({ name: input.kind, kind: "command", input, errors: [] }))
  const [creation, deletion] = description({ context: { candidateId: "current" }, operations }).operations
  const required = { optional: false, nullable: false }
  assert.deepEqual(creation.input, { ...create, ...required, maxColumnGroups: 16, child: { ...child, ...required } })
  assert.deepEqual(deletion.input, { ...remove, ...required, uniqueBy: "id" })
})
