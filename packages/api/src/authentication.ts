import type { Contract } from "./contracts.js"
import type { Input, Output } from "./input.js"
import { Column, type Fields, type Values } from "./fields.js"

const verificationId = new Column<string, "verificationId", false, false>({ kind: "verificationId" }, false)
type Text = Column<string, "text">
export type PasswordFields = { userAccount: Text, password: Column<string, "password"> }
export type SmsFields = { verificationId: typeof verificationId, code: Column<string, "verificationCode"> }
export type AcceptanceFields = { verificationId: typeof verificationId }
export type PhoneRequest = Contract<"request", { phone: Text }, { readonly phone: string }>
export type LoginRequest = Contract<"loginRequest">
export type Acceptance = Contract<"codeResponse", AcceptanceFields, { readonly verificationId: string }>

function declarationOnly(): never {
  throw new TypeError("认证能力只用于声明")
}

export const authentication = Object.freeze({
  verificationId,
  loginWithPassword(_input: Values<PasswordFields>): void { declarationOnly() },
  sendLoginCode(_input: InstanceType<PhoneRequest>): InstanceType<Acceptance> { return declarationOnly() },
  loginWithSms(_input: Values<SmsFields>): void { declarationOnly() }
})

function requiredText(field: Fields[string] | undefined) {
  return field && !field.isOptional && field.rule.kind === "text" && !field.rule.nullable
}

export function checkLogin(fields: Fields) {
  const password = requiredText(fields.userAccount) && fields.password?.kind === "password"
  const sms = fields.verificationId === verificationId && fields.code?.kind === "verificationCode"
  if (Object.keys(fields).length !== 2 || !(password || sms)) throw new TypeError("认证输入字段不匹配")
}

export function checkAcceptance(fields: Fields) {
  if (Object.keys(fields).length !== 1 || fields.verificationId !== verificationId) {
    throw new TypeError("发码响应只能声明申请标识")
  }
}

// 这里仅检查声明。实际调用、原列身份与应用选用由编译器核对。
export function checkAuthentication(request: Input | LoginRequest | undefined, response: Output | Acceptance | undefined) {
  if (request?.role === "loginRequest" && !response) return
  if (request?.role === "request" && response?.role === "codeResponse" &&
      Object.keys(request.fields).length === 1 && requiredText(request.fields.phone)) return
  throw new TypeError("公开认证命令的请求与响应不匹配")
}
