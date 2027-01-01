import assert from "node:assert/strict"
import { test } from "node:test"
import { Decimal, Instant } from "@nowui/core"
import { api, Field, Model, readResponse, Request, Response } from "@nowui/api"

function unexpected() {
  assert.fail("SDK 不应执行声明中的回调")
}

test("集合版本保留来源外键，响应必须返回规范的正 Int64", () => {
  const source = Field.reference(unexpected)
  const revision = Field.collectionVersion(source)
  assert.equal(revision.rule.source, source)
  assert.ok(Object.isFrozen(revision.rule))
  const scope = Response({ revision })
  const read = api.query({ response: Response({ scope: Field.object(scope) }), execute: unexpected })
  const decode = revision => read.decodeOutput(JSON.stringify({ scope: { revision } })).scope.revision
  assert.equal(decode("1"), 1n)
  assert.equal(decode("9223372036854775807"), 9223372036854775807n)
  for (const raw of [undefined, null, 1, "0", "-1", "01", "+1", "9223372036854775808"]) {
    assert.throws(() => decode(raw), /output\.scope\.revision /)
  }
})

test("集合版本要求非空外键，只作必填的响应投影", () => {
  const source = Field.reference(unexpected)
  for (const wrong of [
    null, Field.primaryKey(), Field.int64(), source.optional(), Field.reference(unexpected, { nullable: true }),
    Field.reference(null), { ...source }
  ]) assert.throws(() => Field.collectionVersion(wrong), /必填非空外键/)

  const revision = Field.collectionVersion(source)
  assert.throws(() => Model({ id: Field.primaryKey(), revision }), /持久化/)
  assert.throws(() => revision.optional(), /不可省略/)
  assert.throws(() => revision.with({ nullable: false }), /只能收紧标量/)
  assert.throws(() => Field.array(revision), /数组项/)
  assert.throws(() => Field.via(source, revision), /关联投影/)
  const input = api.command({ request: Request({ revision }), execute: unexpected })
  assert.throws(() => input.encodeInput({ revision: 1n }), /input\.revision .*响应投影/)
})

test("额外错误码按原文核对，不能重复或冒用框架错误", () => {
  const response = Response({ label: Field.text({ maxLength: 10 }) })
  const declare = errors => api.query({ errors, response, execute: unexpected })
  const valid = ["INCOMPLETE_GROUP", "A", "A1_".repeat(21)]
  assert.deepEqual(declare(valid).errors, valid)
  assert.throws(() => declare(["A", "A"]), TypeError)
  for (const code of [
    "", "bad_case", "1A", "_A", "Ａ", "A\n", "A".repeat(64), null, ["OK"],
    "INVALID_INPUT", "LIMIT", "FORBIDDEN", "BUILD_MISMATCH", "DATABASE_UNVERIFIED",
    "OVERLOADED", "EXECUTION_FAILED", "CONFLICT", "COMMIT_UNKNOWN", "CANCELLED"
  ]) {
    assert.throws(() => declare([code]), TypeError)
    assert.throws(() => api.command({ errors: [code], execute: unexpected }), TypeError)
    assert.throws(() => api.fail(code), TypeError)
  }
})

test("关系延迟绑定，字段收紧不改变创建默认值，系统字段受保护", () => {
  class Entry extends Model({
    entryId: Field.primaryKey(),
    parentId: Field.reference(() => Entry, { nullable: true }),
    label: Field.text({ maxLength: 20, nullable: true, default: null }),
    state: Field.enum(["active", "closed"], { default: "active" })
  }, unexpected) {}
  const field = Entry.fields.label
  const limited = field.with({ maxLength: 3, nullable: false })
  assert.equal(field.rule.maxLength, 20)
  assert.equal(field.rule.default, null)
  assert.equal(limited.hasDefault, false)
  assert.equal(limited.rule.nullable, false)
  assert.throws(() => limited.with({ maxLength: 4 }), RangeError)
  assert.throws(() => Field.integer({ min: 1 }).with({ min: 0 }), RangeError)
  assert.throws(() => Model({ key: Field.primaryKey(), createdAt: Field.instant() }), TypeError)
  assert.throws(() => Model({ key: Field.primaryKey(), price: Field.decimal({ precision: 3, scale: 1, currency: "code" }) }), TypeError)
})

test("整数与布尔默认值须符合可空性、类型和范围，缺项不触发补值", () => {
  const adjustment = Field.integer({ min: -8, max: 12, nullable: true, default: 0 })
  const reviewed = Field.boolean({ nullable: true, default: false })
  assert.equal(Field.integer({ nullable: true }).hasDefault, false)
  assert.equal(Field.integer({ nullable: true, default: null }).hasDefault, true)
  assert.equal(adjustment.rule.default, 0)
  assert.equal(reviewed.rule.default, false)
  for (const options of [
    { min: 1, max: 0 }, { min: Number.MIN_SAFE_INTEGER - 1 }, { max: Number.MAX_SAFE_INTEGER + 1 },
    { max: undefined }, { min: 0.5 }
  ]) assert.throws(() => Field.integer(options), RangeError)
  for (const value of [-9, 13, null, false, 1.5]) {
    assert.throws(() => Field.integer({ min: -8, max: 12, default: value }), TypeError)
  }
  for (const value of [0, "false", null]) assert.throws(() => Field.boolean({ default: value }), TypeError)
  assert.throws(() => Field.boolean({ nullable: "false", default: null }), TypeError)

  const query = api.query({
    request: Request({ adjustment: adjustment.optional(), reviewed: reviewed.optional() }),
    response: Response({ adjustment, reviewed }), execute: unexpected
  })
  assert.equal(query.encodeInput({}), "{}")
  assert.throws(() => query.decodeOutput("{}"), /缺少/)
  for (const [number, flag] of [[-8, true], [12, false], [0, false], [null, null]]) {
    const row = { adjustment: number, reviewed: flag }
    const raw = query.encodeInput(row)
    assert.equal(raw, JSON.stringify(row))
    assert.deepEqual({ ...query.decodeOutput(raw) }, row)
  }
  for (const [number, flag] of [[-9, false], [13, true], [0, 0], [null, "false"]]) {
    const row = { adjustment: number, reviewed: flag }
    assert.throws(() => query.encodeInput(row), TypeError)
    assert.throws(() => query.decodeOutput(JSON.stringify(row)), TypeError)
  }
})

test("枚举键必须是完整的非空文本，保留原有 Unicode 和大小写", () => {
  for (const values of [[], [""], ["a", "a"], ["a", , "b"], ["a\0b"], ["\ud800"], ["\udfff"]]) {
    assert.throws(() => Field.enum(values), TypeError)
  }
  assert.throws(() => Field.enum(["active"], { default: "missing" }), TypeError)
  const keys = ["甲", "😀", "A", "a", "é", "e\u0301"]
  const state = Field.enum(keys, { nullable: true, default: "甲" })
  const read = api.query({
    request: Request({ state: state.optional() }), response: Response({ state }), execute: unexpected
  })
  for (const value of [...keys, null]) {
    const raw = read.encodeInput({ state: value })
    assert.equal(raw, JSON.stringify({ state: value }))
    assert.equal(read.decodeOutput(raw).state, value)
  }
  assert.equal(read.encodeInput({}), "{}")
  assert.throws(() => read.decodeOutput("{}"), /state/)
  keys[0] = "乙"
  assert.throws(() => read.encodeInput({ state: "乙" }), /state/)
  assert.throws(() => read.decodeOutput('{"state":"\\u0000"}'), /state/)
})

test("空输入、确认和带结果的命令分别检查，拒绝宽响应", () => {
  const ack = api.command({ execute: unexpected })
  assert.equal(ack.encodeInput({}), "{}")
  assert.equal(ack.decodeOutput(""), undefined)
  assert.throws(() => ack.encodeInput({ extra: true }), /合同外/)
  assert.throws(() => ack.decodeOutput("{}"), /只确认/)
  const response = Response({ state: Field.enum(["active", "closed"]) })
  const result = api.command({ response, errors: ["INCOMPLETE"], execute: unexpected })
  assert.equal(result.decodeOutput('{"state":"closed"}').state, "closed")
  assert.throws(() => result.decodeOutput('{"state":"active","hidden":0}'), /合同外/)
  assert.throws(() => result.decodeOutput('{"state":"other"}'), /枚举/)
  assert.throws(() => result.decodeOutput('{}'), /缺少/)
  assert.throws(() => Response({}), /不能为空/)
})

test("互斥分支和对象逐层校验，数组嵌套共用输入预算", () => {
  const labels = Request({ values: Field.array(Field.text({ maxLength: 10 }), { minItems: 1 }) })
  const id = Request({ value: Field.integer() })
  const request = Request({
    source: Field.variant("kind", { labels, id }),
    details: Field.object(labels, { nullable: true })
  })
  const submit = api.command({ request, execute: unexpected })
  const source = { kind: "labels", values: ["一", "二"] }
  assert.deepEqual(JSON.parse(submit.encodeInput({ source, details: null })), { source, details: null })
  for (const invalid of [{ ...source, value: 0 }, { kind: "id" }, { kind: "unknown" }, { kind: "labels", values: [] }]) {
    assert.throws(() => submit.encodeInput({ source: invalid, details: null }), /input.source/)
  }
  assert.throws(() => submit.encodeInput({ source, details: { values: Array(99).fill("文") } }), /数组项数/)
})

test("精确值无损往返，传输只接受唯一编码，整数保留原始语法", () => {
  const fields = {
    count: Field.int64(), rate: Field.decimal({ precision: 4, scale: 2 }),
    at: Field.instant(), rank: Field.integer()
  }
  const read = api.query({ request: Request(fields), response: Response(fields), execute: unexpected })
  const input = {
    count: -9223372036854775808n, rate: Decimal.parse("1.2").value,
    at: Instant.parse("2028-02-29T09:30:00.000001+08:00").value, rank: 1
  }
  const body = read.encodeInput(input)
  assert.equal(body, '{"count":"-9223372036854775808","rate":"1.20","at":"2028-02-29T01:30:00.000001Z","rank":1}')
  const output = read.decodeOutput(body)
  assert.equal(output.count, input.count)
  assert.equal(output.rate.compare(input.rate), 0)
  assert.equal(output.at.compare(input.at), 0)
  assert.ok(Object.isFrozen(output))
  for (const rate of ["1.201", "100", "-9999"]) {
    assert.throws(() => read.encodeInput({ ...input, rate: Decimal.parse(rate).value }), /超出精度/)
  }
  for (const invalid of [
    body.replace("1.20", "1.2"), body.replace("1.20", "01.20"),
    body.replace(".000001Z", ".1Z"), body.replace("-922", "-0922"),
    body.replace('"rank":1', '"rank":9007199254740990.1'),
    body.replace('"rank":1', '"rank":1e-400'),
    body.replace('"rank":1', '"rank":1.0000000000000001'),
    body.replace('"rank":1', '"rank":1,"\\u0072ank":2')
  ]) assert.throws(() => read.decodeOutput(invalid), TypeError)
})

test("计数和普通整数合计按 Int64 解码，极值沿用原列范围，可空也必须返回", () => {
  const value = Field.integer({ min: -8, max: 12, nullable: true, default: 0 })
  const row = Response({
    count: Field.count(), total: Field.sum(value), low: Field.min(value), high: Field.max(value)
  })
  const query = api.query({ response: Response({ list: Field.array(row) }), execute: unexpected })
  const decode = list => query.decodeOutput(JSON.stringify({ list })).list
  assert.deepEqual(decode([]), [])
  const raw = { count: "3", total: "-4", low: -4, high: 0 }
  const groups = decode([raw, { count: "2", total: null, low: null, high: null }])
  assert.deepEqual({ ...groups[0] }, { count: 3n, total: -4n, low: -4, high: 0 })
  assert.deepEqual({ ...groups[1] }, { count: 2n, total: null, low: null, high: null })
  assert.ok(Object.isFrozen(groups) && Object.isFrozen(groups[0]))
  for (const [name, invalid] of [
    ["count", [null, "-1", "00", "9223372036854775808", 3]],
    ["total", [undefined, "-0", "01", "-9223372036854775809", -4]],
    ["low", [undefined, -9, "-4"]], ["high", [undefined, 13, false]]
  ]) {
    for (const value of invalid) {
      assert.throws(() => decode([raw, { ...raw, [name]: value }]),
        error => error instanceof TypeError && error.message.startsWith("output.list[1]." + name + " "))
    }
  }
  assert.throws(() => decode(Array(101).fill(raw)), /数组项数/)
})

test("聚合只解码支持的响应，合计不受单个整数的范围限制", () => {
  const source = Field.integer({ min: -8, max: 12 })
  const response = Response({
    count: Field.count(), total: Field.sum(source), low: Field.min(source), high: Field.max(source)
  })
  const read = api.query({ response, execute: unexpected })
  const raw = { count: "9223372036854775807", total: "-9223372036854775808", low: -8, high: 12 }
  assert.deepEqual({ ...read.decodeOutput(JSON.stringify(raw)) }, {
    count: 9223372036854775807n, total: -9223372036854775808n, low: -8, high: 12
  })
  for (const name of ["total", "low", "high"]) {
    assert.throws(() => read.decodeOutput(JSON.stringify({ ...raw, [name]: null })), TypeError)
  }
  const empty = api.query({
    response: Response({ count: Field.count(), total: Field.sum(source, { nullable: true }) }),
    execute: unexpected
  })
  assert.deepEqual({ ...empty.decodeOutput('{"count":"0","total":null}') }, { count: 0n, total: null })
  for (const field of Object.values(response.fields)) {
    const input = api.query({ request: Request({ field }), response, execute: unexpected })
    assert.throws(() => input.encodeInput({ field: 0 }), /input.field 聚合字段/)
  }
  for (const field of [
    Field.sum(Field.int64({ nullable: true })),
    Field.min(Field.text({ maxLength: 8, nullable: true })),
    Field.max(Field.decimal({ precision: 4, scale: 2, nullable: true }))
  ]) {
    const invalid = api.query({ response: Response({ field }), execute: unexpected })
    assert.throws(() => invalid.decodeOutput('{"field":null}'), /output.field 当前仅支持普通整数/)
  }
  const reference = Field.reference(unexpected)
  const via = field => api.query({ response: Response({ field: Field.via(reference, field) }), execute: unexpected })
  assert.equal(via(source).decodeOutput('{"field":0}').field, 0)
  assert.throws(() => via(Field.count()).decodeOutput('{"field":"3"}'), /output.field 关联投影/)
})

test("固定小数位覆盖纯小数和整数边界，币种不得省略或自动转换", () => {
  const response = Response({
    fraction: Field.decimal({ precision: 3, scale: 3 }),
    amount: Field.decimal({ precision: 2, scale: 0, currency: "unit" }),
    unit: Field.currency()
  })
  const read = api.query({ response, execute: unexpected })
  const valid = { fraction: "-0.010", amount: "99", unit: "USD" }
  const value = read.decodeOutput(JSON.stringify(valid))
  assert.equal(value.fraction.toString(), "-0.01")
  assert.equal(value.amount.toString(), "99")
  assert.equal(value.unit, "USD")
  for (const patch of [
    { fraction: "1.000" }, { fraction: "-0.000" }, { amount: "100" }, { amount: "99.0" },
    { amount: 99 }, { unit: undefined }, { unit: "usd" }, { unit: "USD " }
  ]) assert.throws(() => read.decodeOutput(JSON.stringify({ ...valid, ...patch })), TypeError)
})

test("游标分页只接受游标合同，局部上限不能小于默认值", () => {
  assert.throws(() => Request.page({}, { maxPageSize: 5 }), RangeError)
  const request = Request.cursorPage({}, { maxPageSize: 5, defaultPageSize: 2 })
  const response = Response.cursorPage(Response({ name: Field.text({ maxLength: 10 }) }))
  const read = api.query({ request, response, execute: unexpected })
  assert.equal(read.encodeInput({}), "{}")
  assert.throws(() => read.encodeInput({ pageSize: 6 }), /页长/)
  assert.throws(() => read.encodeInput({ pageIndex: 1 }), /合同外/)
  assert.equal(read.decodeOutput('{"list":[],"next":null}').next, null)
})

test("传输层按字节读取，超限停止，保留跨分块的 UTF-8 字符", async () => {
  const bytes = new TextEncoder().encode('{"name":"甲","version":"9007199254740993"}')
  const split = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 10))
      controller.enqueue(bytes.slice(10))
      controller.close()
    }
  })
  assert.deepEqual(await readResponse(new globalThis.Response(split)), { name: "甲", version: "9007199254740993" })
  await assert.rejects(readResponse(new globalThis.Response(new Uint8Array([34, 0xff, 34]))), TypeError)

  let stopped = false
  const large = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(256 * 1024))
      controller.enqueue(new Uint8Array(1))
    },
    cancel() { stopped = true }
  })
  await assert.rejects(readResponse(new globalThis.Response(large)), /256 KiB/)
  assert.ok(stopped)
})

test("传输层嵌套数组共享项数预算，字符串内的符号不参与计数", async () => {
  const body = count => new globalThis.Response(JSON.stringify({
    name: '["}],', rows: [{ children: Array(count).fill(0) }], empty: []
  }))
  assert.equal((await readResponse(body(1023))).rows[0].children.length, 1023)
  await assert.rejects(readResponse(body(1024)), /累计项数/)
})
