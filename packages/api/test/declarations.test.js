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
  const sparse = [0, , 2]
  assert.throws(() => command.encodeInput({ values: sparse }), /input\.values\[1\].*空洞/)
  sparse.extra = 1
  assert.throws(() => command.encodeInput({ values: sparse }), /input\.values\[1\].*空洞/)
  assert.throws(() => command.encodeInput({ values: Object.assign([0], { extra: 1 }) }), /额外属性/)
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

test("敏感文本派生保留原列，脱敏投影只声明来源和规则", () => {
  const source = Field.text({ maxLength: 32, sensitive: true, nullable: true })
  const model = Model({ id: Field.primaryKey(), value: source })
  const masked = Field.masked(model.fields.value, "phone")
  assert.deepEqual(masked.rule, { kind: "masked", source, mask: "phone" })
  assert.equal(masked.rule.source, source)
  assert.ok(Object.isFrozen(masked.rule))
  const narrowed = source.with({ nullable: false, maxLength: 16 })
  for (const field of [source.optional(), narrowed, narrowed.optional()]) {
    assert.equal(field.rule.sensitive, true)
    assert.equal(field.rule.source, source)
    assert.throws(() => Field.masked(field, "phone"), TypeError)
  }
  assert.throws(() => source.with({ sensitive: false }), TypeError)
  const write = api.command({ request: Request({ value: narrowed.optional() }), execute: unexpected })
  assert.equal(write.encodeInput({}), "{}")
  assert.throws(() => write.encodeInput({ value: null }), /input\.value/)
  for (const field of [null, Field.text({ maxLength: 32 }), Field.integer(), masked, { ...source }]) {
    assert.throws(() => Field.masked(field, "phone"), TypeError)
  }
  assert.throws(() => Field.masked(source, "other"), TypeError)
  for (const options of [{ sensitive: false }, { sensitive: true, default: null }, { searchable: true }]) {
    assert.throws(() => Field.text({ maxLength: 32, ...options }), TypeError)
  }
  for (const declare of [Request, Request.page, Request.cursorPage]) {
    assert.throws(() => declare({ masked }), /只能用于响应/)
  }
  assert.throws(() => Model({ id: Field.primaryKey(), masked }), /持久化/)
  assert.throws(() => masked.optional(), /不可省略/)
  assert.throws(() => masked.with({ nullable: false }), /只能收紧标量/)
  assert.throws(() => Field.array(masked), /数组项/)
  assert.throws(() => Field.via(Field.reference(unexpected), masked), /关联投影/)
})

test("脱敏投影必须出现，仅原列可空时接受显式空值", () => {
  const read = value => api.query({ response: Response({ value }), execute: unexpected })
  for (const nullable of [false, true]) {
    const source = Field.text({ maxLength: 32, sensitive: true, nullable })
    const output = read(Field.masked(source, "phone"))
    assert.equal(output.decodeOutput('{"value":"***"}').value, "***")
    if (nullable) assert.equal(output.decodeOutput('{"value":null}').value, null)
    else assert.throws(() => output.decodeOutput('{"value":null}'), /output\.value/)
    for (const body of ["{}", '{"value":false}', '{"value":[]}']) {
      assert.throws(() => output.decodeOutput(body), /output\.value/)
    }
    assert.throws(() => read(source).decodeOutput('{"value":"***"}'), /未核准敏感原文/)
  }
})

test("敏感来源在关联和极值声明时拒绝，不能靠可空关联跳过核对", () => {
  const link = Field.reference(unexpected, { nullable: true })
  const source = Field.text({ maxLength: 32, sensitive: true, nullable: true })
  for (const field of [source, source.with({ maxLength: 8 }), source.optional()]) {
    assert.throws(() => Field.via(link, field), /非敏感原列/)
    assert.throws(() => Field.min(field), /敏感文本/)
    assert.throws(() => Field.max(field), /敏感文本/)
  }
  const value = Field.via(link, Field.text({ maxLength: 8 }))
  const query = api.query({ response: Response({ value }), execute: unexpected })
  assert.equal(query.decodeOutput('{"value":null}').value, null)
})

test("嵌套用途按合同核对，缺项、空数组和空对象均不能改变方向", () => {
  const source = Field.text({ maxLength: 32, sensitive: true, nullable: true })
  const input = Request({ value: source.optional() })
  for (const field of [source, source.with({ maxLength: 8 }), Field.masked(source, "phone")]) {
    const output = Response({ field })
    for (const value of [Field.object(output, { nullable: true }), Field.object(output).optional(), Field.array(output)]) {
      for (const declare of [Request, Request.page, Request.cursorPage]) {
        assert.throws(() => declare({ value }), /嵌套合同方向/)
      }
    }
    assert.throws(() => Field.variant("tag", { invalid: output }), /请求合同/)
    assert.throws(() => api.command({ request: output, execute: unexpected }), /请求合同/)
  }
  assert.throws(() => Response({ value: Field.object(input) }), /嵌套合同方向/)
  assert.throws(() => Response({ value: Field.array(input) }), /嵌套合同方向/)
  assert.throws(() => api.query({ response: input, execute: unexpected }), /响应合同/)
  const request = Request({ object: Field.object(input, { nullable: true }), list: Field.array(input) })
  const command = api.command({ request, execute: unexpected })
  assert.equal(command.encodeInput({ object: null, list: [{}, { value: null }] }), '{"object":null,"list":[{},{"value":null}]}')
  const row = Response({ value: Field.masked(source, "phone") })
  const query = api.query({ response: Response({ list: Field.array(row) }), execute: unexpected })
  assert.equal(query.decodeOutput('{"list":[{"value":null}]}').list[0].value, null)
})

test("普通查询与命令只记录显式访问例外，不改变编解码", () => {
  const request = Request({ flag: Field.boolean() })
  const response = Response({ flag: Field.boolean() })
  for (const options of [{}, { access: "public" }, { access: "authenticated" }]) {
    const definition = { ...options, request, response, execute: unexpected }
    for (const operation of [api.query(definition), api.command(definition)]) {
      assert.equal(Object.hasOwn(operation, "access"), Object.hasOwn(options, "access"))
      assert.equal(operation.access, options.access)
      const body = operation.encodeInput({ flag: false })
      assert.equal(body, '{"flag":false}')
      assert.equal(operation.decodeOutput(body).flag, false)
    }
  }
})

test("访问例外不接受隐式值、继承属性或访问器", () => {
  const response = Response({ flag: Field.boolean() })
  for (const declare of [api.query, api.command]) {
    const definition = { response, execute: unexpected }
    for (const access of [null, undefined, true, "PUBLIC", ""]) {
      assert.throws(() => declare({ ...definition, access }), TypeError)
    }
    assert.throws(() => declare({ ...definition, get access() { return unexpected() } }), TypeError)
    assert.throws(() => declare(Object.assign(Object.create({ access: "public" }), definition)), TypeError)
  }
})
