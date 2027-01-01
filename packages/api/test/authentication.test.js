import assert from "node:assert/strict"
import { test } from "node:test"
import { api, authentication, Field, Model, Request, Response } from "@nowui/api"

function unexpected() {
  assert.fail("认证声明不能执行回调或读取提交内容")
}

const { verificationId } = authentication
const userAccount = Field.text({ maxLength: 32 })
const phone = Field.text({ maxLength: 32, sensitive: true, nullable: true })
const passwordRequest = Request({ userAccount, password: Field.password() })
const smsRequest = Request({ verificationId, code: Field.verificationCode() })
const sendRequest = Request({ phone: phone.with({ nullable: false }) })
const acceptance = Response({ verificationId })

test("认证命令只声明合同，普通编码在取值前停止", () => {
  const input = new Proxy({}, { ownKeys: unexpected, get: unexpected, getPrototypeOf: unexpected })
  const definitions = [
    { request: passwordRequest }, { request: smsRequest }, { request: sendRequest, response: acceptance }
  ]
  for (const definition of definitions) {
    const operation = api.command({ access: "public", ...definition, execute: unexpected })
    assert.equal(operation.access, "public")
    assert.equal(operation.recovery, undefined)
    assert.throws(() => operation.encodeInput(input), /普通输入编码/)
    assert.throws(() => api.command({ ...definition, execute: unexpected }), /认证合同/)
    assert.throws(() => api.command({ ...definition, access: "authenticated", execute: unexpected }), /认证合同/)
    for (const extra of [{ recovery: "receipt" }, { locks: {} }, { errors: [] }]) {
      assert.throws(() => api.command({ access: "public", ...definition, ...extra, execute: unexpected }), TypeError)
    }
  }
})

test("认证专用字段不能派生、嵌套或借普通声明使用", () => {
  assert.throws(() => Field.password({ nullable: true }), TypeError)
  assert.throws(() => Field.verificationCode({ default: null }), TypeError)
  for (const field of [Field.password(), Field.verificationCode(), verificationId]) {
    assert.throws(() => field.optional(), TypeError)
    assert.throws(() => field.with({}), TypeError)
    assert.throws(() => Model({ key: Field.primaryKey(), value: field }), TypeError)
    assert.throws(() => Response({ value: field }), TypeError)
    assert.throws(() => Request.page({ value: field }), TypeError)
    assert.throws(() => Field.array(field), TypeError)
  }
  for (const contract of [passwordRequest, smsRequest, acceptance]) {
    assert.throws(() => Field.object(contract), TypeError)
    assert.throws(() => Field.array(contract), TypeError)
    assert.throws(() => Field.variant("kind", { x: contract }), TypeError)
  }
  assert.throws(() => Request({ userAccount, password: Field.verificationCode() }), TypeError)
  assert.throws(() => Request({ verificationId: Field.primaryKey(), code: Field.verificationCode() }), TypeError)
  assert.throws(() => api.query({ request: smsRequest, response: Response({ n: Field.integer() }), execute: unexpected }), TypeError)
  const command = (request, response) => api.command({ access: "public", request, response, execute: unexpected })
  assert.throws(() => command(passwordRequest, acceptance), TypeError)
  assert.throws(() => command(Request({ phone }), acceptance), TypeError)
  const ordinary = Response({ verificationId: Field.primaryKey() })
  assert.throws(() => command(smsRequest, ordinary), TypeError)
  // 普通字段同名不产生认证意图，实际具名调用由编译器核验。
  assert.throws(() => command(sendRequest, ordinary).encodeInput({}), /缺少必填字段/)
  const disguised = { ...smsRequest, role: "request" }
  assert.throws(() => command(disguised, ordinary), /认证字段/)
})

test("发码响应只有共享的申请标识，按小写 UUID 校验", () => {
  const operation = api.command({ access: "public", request: sendRequest, response: acceptance, execute: unexpected })
  const id = "aaaaaaaa-0000-4000-8000-000000000000"
  assert.equal(operation.decodeOutput(JSON.stringify({ verificationId: id })).verificationId, id)
  for (const value of [null, "", id.toUpperCase(), undefined]) {
    assert.throws(() => operation.decodeOutput(JSON.stringify({ verificationId: value })), TypeError)
  }
  assert.throws(() => operation.decodeOutput(JSON.stringify({ verificationId: id, extra: true })), TypeError)
})
