import assert from "node:assert/strict"
import { test } from "node:test"
import { api, application, db, Field, lock, Model, Request, Response } from "@nowui/api"

function unexpected() {
  assert.fail("声明和编码不能执行回调或调用访问器")
}

test("模型只能声明一个主键，系统字段不可覆盖", () => {
  const key = Field.primaryKey()
  const Declaration = Model({ key }, unexpected)
  assert.ok(Object.isFrozen(Declaration.fields))
  assert.equal(Declaration.fields.key, key)
  assert.throws(() => new Declaration(), TypeError)
  assert.throws(() => Model({}), /一个主键/)
  assert.throws(() => Model({ a: key, b: key }), /一个主键/)
  for (const name of ["version", "createdAt", "updatedAt"]) {
    assert.throws(() => Model({ key, [name]: Declaration.fields[name] }), /系统字段/)
  }
})

test("操作按声明身份装配，多个集合不能重复选择同一操作", () => {
  const response = Response({ value: Field.integer() })
  const query = api.query({ response, execute: unexpected })
  const command = api.command({ execute: unexpected })
  const both = api.operations([query, command])
  const same = api.operations([command])
  assert.deepEqual(application({ operations: [] }).operations, [])
  assert.deepEqual(application({ operations: [both] }).operations[0].members, [query, command])
  assert.throws(() => application({ operations: [both, same] }), /只能选用一次/)
  assert.throws(() => db.select(response), /NowUI Server/)
  assert.equal("execute" in query, false)
  assert.equal("execute" in command, false)
})

test("锁映射仅用于声明，确认命令不返回持锁信息或正文", () => {
  const key = Field.primaryKey()
  const parameter = lock({ key })
  assert.throws(() => parameter.exclusive([]), /NowUI Server/)
  assert.throws(() => lock({ key: key.optional() }), TypeError)
  const definition = { request: Request({ key }), locks: { slot: unexpected }, execute: unexpected }
  const errors = ["A", "A1_".repeat(21)]
  const command = api.command({ ...definition, errors })
  assert.deepEqual(command.errors, errors)
  assert.equal("locks" in command || "locked" in command, false)
  assert.equal(command.decodeOutput(""), undefined)
  assert.throws(() => command.decodeOutput("{}"), /只确认/)
  assert.throws(() => api.command({ ...definition, errors: ["CONFLICT"] }), TypeError)
  assert.throws(() => api.command({ ...definition, recovery: "receipt" }), TypeError)
  assert.throws(() => api.query({ ...definition, response: Response({ key }) }), TypeError)
})

test("字段收紧只改变派生字段，输入可省略与可空分别判断", () => {
  const field = Field.boolean({ nullable: true, default: false })
  const required = field.with({ nullable: false })
  assert.equal(field.rule.default, false)
  assert.equal(required.hasDefault, false)
  assert.throws(() => Field.boolean({ default: 0 }), TypeError)
  const commandFor = value => api.command({
    request: Request({ value: value.optional() }), execute: unexpected
  })
  const nullable = commandFor(field)
  const nonNull = commandFor(required)
  for (const operation of [nullable, nonNull]) {
    assert.equal(operation.encodeInput({}), "{}")
    assert.equal(operation.encodeInput({ value: false }), '{"value":false}')
    assert.throws(() => operation.encodeInput({ value: undefined }), /input\.value/)
  }
  assert.equal(nullable.encodeInput({ value: null }), '{"value":null}')
  assert.throws(() => nonNull.encodeInput({ value: null }), /input\.value/)
})

test("枚举键区分原始码点，拒绝稀疏数组和无效文本", () => {
  for (const keys of [[], [""], ["a", "a"], ["a", , "b"], ["\0"], ["\ud800"]]) {
    assert.throws(() => Field.enum(keys), TypeError)
  }
  const value = Field.enum(["é", "e\u0301"])
  const command = api.command({ request: Request({ value }), execute: unexpected })
  assert.notEqual(command.encodeInput({ value: "é" }), command.encodeInput({ value: "e\u0301" }))
})

test("偏移上限由本次页长决定，分页参数不可重声明", () => {
  const response = Response.page(Response({ value: Field.integer() }))
  const query = api.query({ request: Request.page({}), response, execute: unexpected })
  assert.throws(() => Request.page({ pageIndex: Field.integer() }), /分页字段/)
  for (const pageSize of [1, 20, 100]) {
    const pageIndex = 100000 / pageSize + 1
    const input = { pageIndex, pageSize }
    assert.deepEqual(JSON.parse(query.encodeInput(input)), input)
    assert.throws(() => query.encodeInput({ pageIndex: pageIndex + 1, pageSize }), /偏移/)
  }
})

test("数组项数预算按次计算，拒绝空洞和访问器", () => {
  const request = Request({ values: Field.array(Field.integer()) })
  const command = api.command({ request, execute: unexpected })
  const full = { values: Array(100).fill(0) }
  const accessor = Object.defineProperty([0], 0, { get: unexpected })
  assert.equal(command.encodeInput(full), JSON.stringify(full))
  for (const values of [Array(101).fill(0), Array(1), accessor]) {
    assert.throws(() => command.encodeInput({ values }), TypeError)
  }
  assert.equal(command.encodeInput(full), JSON.stringify(full))
})

test("正文恰好达到字节上限可用，转义或多字节文本多出一字节即拒绝", () => {
  const maxBytes = 256 * 1024
  const request = Request({ value: Field.text({ maxLength: maxBytes }) })
  const command = api.command({ request, execute: unexpected })
  const available = maxBytes - Buffer.byteLength('{"value":""}')
  for (const character of ["\n", "字"]) {
    const width = Buffer.byteLength(JSON.stringify(character)) - 2
    const value = character.repeat(Math.floor(available / width)) + "x".repeat(available % width)
    assert.equal(Buffer.byteLength(command.encodeInput({ value })), maxBytes)
    assert.throws(() => command.encodeInput({ value: value + "x" }), /256 KiB/)
  }
})
