import assert from "node:assert/strict"
import { test } from "node:test"
import { DateOnly, Decimal, Instant, Int64, LocalDateTime, TimeOnly } from "@nowui/core"

function parse(type, text) {
  const result = type.parse(text)
  assert.ok(result.ok, text)
  return result.value
}

function rejects(type, text, reason) {
  assert.deepEqual(type.parse(text), { ok: false, reason }, text)
}

test("按单项上限、完整语法、值域的顺序返回错误", () => {
  for (const type of [Int64, Decimal, DateOnly, TimeOnly, LocalDateTime, Instant]) {
    rejects(type, " ".repeat(1025), "limit")
    rejects(type, "", "format")
  }
  for (const text of ["+1", "１２", "0xff", "1e1", " 1", "1\n", ".2", "1."]) {
    rejects(Decimal, text, "format")
    rejects(Int64, text, "format")
  }
  rejects(LocalDateTime, "2026-02-29T23:70Z", "format")
  rejects(Instant, "0000-01-01T09:00Z", "format")
})

test("Int64 接受两端边界，越界不能回绕", () => {
  assert.equal(parse(Int64, "-9223372036854775808"), -(2n ** 63n))
  assert.equal(parse(Int64, "9223372036854775807"), 2n ** 63n - 1n)
  assert.equal(parse(Int64, "-000"), 0n)
  rejects(Int64, "-9223372036854775809", "range")
  rejects(Int64, "9223372036854775808", "range")
  rejects(Int64, "1.0", "format")
})

const cents = { scale: 2, rounding: "halfUp" }

test("不同小数位按值计算，逐项舍入与合计舍入保持区别", () => {
  const value = parse(Decimal, "00.00500")
  const rounded = value.round(cents)
  assert.equal(rounded.add(rounded).add(rounded).toString(), "0.03")
  assert.equal(value.add(value).add(value).round(cents).toString(), "0.02")
  assert.equal(value.subtract(rounded).round(cents).toString(), "-0.01")
  assert.equal(value.toString(), "0.005")
  assert.equal(parse(Decimal, "-0.00").toString(), "0")
  assert.equal(parse(Decimal, "1.00").compare(Decimal.fromInteger(1)), 0)
  assert.equal(parse(Decimal, "-1.01").compare(Decimal.fromInteger(-1)), -1)
})

test("除法直接在目标位舍入，半数远离零", () => {
  const numerator = Decimal.fromInteger(200499999999999999n)
  const denominator = Decimal.fromInteger(100000000000000000n)
  assert.equal(numerator.divide(denominator, cents).toString(), "2")
  assert.equal(Decimal.fromInteger(1).divide(Decimal.fromInteger(-8), cents).toString(), "-0.13")
  assert.equal(parse(Decimal, "-0.025").divide(Decimal.fromInteger(-5), cents).toString(), "0.01")
  assert.equal(parse(Decimal, "0.012").divide(parse(Decimal, "0.004"), cents).toString(), "3")
})

test("计算上限与非法输入可观察，禁止悄悄取整", () => {
  const one = Decimal.fromInteger(1)
  const largest = parse(Decimal, "9".repeat(1000))
  const smallest = parse(Decimal, "0." + "0".repeat(999) + "1")
  rejects(Decimal, "9".repeat(1001), "limit")
  assert.throws(() => largest.add(one), RangeError)
  assert.throws(() => smallest.multiply(smallest), RangeError)
  assert.throws(() => Decimal.fromInteger(10n ** 1000n), RangeError)
  for (const value of [1.5, NaN, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
    assert.throws(() => Decimal.fromInteger(value), RangeError)
  }
  for (const scale of [1.5, -1, 1001, Infinity]) {
    assert.throws(() => one.round({ scale, rounding: "halfUp" }), RangeError)
  }
  assert.throws(() => one.round({ scale: 0, rounding: "floor" }), RangeError)
  assert.throws(() => one.divide(Decimal.fromInteger(0), cents), RangeError)
  assert.throws(() => one.multiply(2), TypeError)
})

test("按公历和日内时间校验，保留无时区的本地值", () => {
  assert.equal(parse(DateOnly, "2000-02-29").toString(), "2000-02-29")
  for (const day of ["0000-01-01", "1900-02-29", "2028-04-31"]) rejects(DateOnly, day, "range")
  for (const clock of ["24:00", "09:60", "23:59:60"]) rejects(TimeOnly, clock, "range")
  for (const clock of ["9:30", "09:30.1", "09:30:00.1234567"]) rejects(TimeOnly, clock, "format")
  assert.equal(parse(TimeOnly, "09:30").compare(parse(TimeOnly, "09:30:00.000001")), -1)
  assert.equal(parse(LocalDateTime, "0001-12-31T23:59:59.9").toString(), "0001-12-31T23:59:59.900000")
  rejects(LocalDateTime, "2028-02-29T09:30Z", "format")
})

test("检查原日历和偏移后再检查 UTC 年份，跨日保留微秒", () => {
  const start = parse(Instant, "0001-01-01T14:00:00.000001+14:00")
  assert.equal(start.toString(), "0001-01-01T00:00:00.000001Z")
  assert.equal(start.compare(parse(Instant, "0001-01-01T00:00:00.000001+00:00")), 0)
  const end = parse(Instant, "9999-12-31T09:59:59.999999-14:00")
  assert.equal(end.toString(), "9999-12-31T23:59:59.999999Z")
  for (const offset of ["-00:00", "+14:01", "-01:60", "-15:00"]) {
    rejects(Instant, "2026-10-31T23:59:59" + offset, "range")
  }
  rejects(Instant, "2026-02-29T00:00:00+01:00", "range")
  rejects(Instant, "0001-01-01T00:00:00+01:00", "range")
  rejects(Instant, "9999-12-31T23:59:59-01:00", "range")
  rejects(Instant, "2026-12-31T23:59:60Z", "range")
})

test("运行时拒绝伪造的值、混用时间类型和脱离值的调用", () => {
  const date = parse(DateOnly, "2028-02-29")
  assert.throws(() => new DateOnly("2028-02-29"), TypeError)
  assert.throws(() => new Decimal(1n, 0), TypeError)
  assert.throws(() => date.compare(parse(TimeOnly, "09:30")), TypeError)
  assert.throws(() => date.compare({ ...date }), TypeError)
  const compare = date.compare
  assert.throws(() => compare(date), TypeError)
})
