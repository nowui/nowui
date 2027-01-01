import {
  checkAcceptance, checkLogin, type Acceptance, type AcceptanceFields, type PasswordFields, type SmsFields
} from "./authentication.js"
import {
  Field, isAuthenticationField, isScalar, systemFields,
  type AuthenticationKind, type Column, type Fields, type Rule, type ValueKind, type Values
} from "./fields.js"

type Role = "loginRequest" | "codeResponse" | "model" | "request" | "pageRequest" | "cursorRequest" | "response"
type RequiredFields = Readonly<Record<string, Column<unknown>>>
type OutputFields = Readonly<Record<string,
  Column<unknown, Exclude<Rule["kind"], AuthenticationKind>, false, boolean, "plain" | "sensitive" | "response">>>
type InputFields<Optional extends boolean = boolean> = Readonly<Record<string,
  Column<unknown, ValueKind, Optional, boolean, "plain" | "sensitive" | "request">>>
type SystemFields = typeof systemFields
type KeyGroup<F extends RequiredFields> = readonly [F[keyof F], ...F[keyof F][]]

type Constraints<F extends RequiredFields> = {
  unique?: readonly (KeyGroup<F> | { fields: KeyGroup<F>, where: (row: Values<F>) => boolean })[]
  indexes?: readonly KeyGroup<F>[]
}

export interface Contract<R extends Role, F extends Fields = Fields, Data extends object = object> {
  readonly role: R
  readonly fields: Readonly<F>
  readonly page?: Readonly<{ maxPageSize: number, defaultPageSize: number }>
  new(): Data
}

function define<R extends Role, F extends Fields>(role: R, fields: F): Contract<R, F, Values<F>> {
  const direction = role === "response" ? "response" : "request"
  for (const { rule } of Object.values(fields)) {
    if (isAuthenticationField(rule.kind) && role !== "loginRequest" && role !== "codeResponse") {
      throw new TypeError("认证字段只能用于专属合同")
    }
    if (rule.kind === "masked" && direction !== "response") throw new TypeError("脱敏投影只能用于响应")
    if (rule.kind === "variant" && direction !== "request") throw new TypeError("互斥分支只能用于请求")
    if (rule.kind !== "object" && rule.kind !== "array") continue
    if (!("rule" in rule.item) && rule.item.role !== direction) {
      throw new TypeError("嵌套合同方向必须与外层一致")
    }
  }
  // 空类只为合同命名。实例侧描述校验后的普通值，声明本身不能创建记录。
  class Declaration {
    static readonly role = role
    static readonly fields = Object.freeze({ ...fields })
    constructor() {
      throw new TypeError("合同声明不能直接实例化")
    }
  }
  return Declaration as Contract<R, F, Values<F>>
}

export function Model<F extends InputFields<false>>(
  fields: F & { [K in keyof SystemFields]?: never },
  constraints?: (fields: Readonly<F>) => Constraints<F>
) {
  const columns = Object.values(fields)
  if (Object.keys(systemFields).some(key => Object.hasOwn(fields, key))) {
    throw new TypeError("不能覆盖系统字段")
  }
  if (columns.filter(field => field.kind === "primaryKey").length !== 1) {
    throw new TypeError("模型必须声明一个主键")
  }
  for (const field of columns) {
    if (field.isOptional || !isScalar(field.rule)) {
      throw new TypeError("模型需要持久化标量字段")
    }
    const rule = field.rule
    if (rule.kind === "decimal" && rule.currency !== undefined && fields[rule.currency]?.kind !== "currency") {
      throw new TypeError("金额必须指向同一模型的币种字段")
    }
  }
  // 仅保存声明，编译器从源码检查集合成员、where 及其可下推性。
  const model = define<"model", F & SystemFields>("model", { ...fields, ...systemFields })
  return Object.assign(model, { constraints })
}

function request<F extends InputFields>(fields: F): Contract<"request", F, Values<F>>
function request(fields: PasswordFields): Contract<"loginRequest", PasswordFields, Values<PasswordFields>>
function request(fields: SmsFields): Contract<"loginRequest", SmsFields, Values<SmsFields>>
function request(fields: Fields) {
  if (Object.values(fields).some(field => isAuthenticationField(field.kind))) {
    checkLogin(fields)
    return define("loginRequest", fields)
  }
  return define("request", fields)
}

type PageOptions = { maxPageSize: number, defaultPageSize?: number }

function pageOptions(fields: Fields, { maxPageSize = 100, defaultPageSize = 20 }: PageOptions = { maxPageSize: 100 }) {
  if (["pageIndex", "pageSize", "cursor"].some(key => Object.hasOwn(fields, key))) {
    throw new TypeError("不能覆盖公共分页字段")
  }
  if (!Number.isSafeInteger(maxPageSize) || !Number.isSafeInteger(defaultPageSize) ||
      defaultPageSize < 1 || defaultPageSize > maxPageSize || maxPageSize > 100) {
    throw new RangeError("分页默认值与上限必须满足 1 ≤ 默认值 ≤ 上限 ≤ 100")
  }
  return { page: Object.freeze({ maxPageSize, defaultPageSize }) }
}

function pageRequest<F extends InputFields>(fields: F, options?: PageOptions) {
  const metadata = pageOptions(fields, options)
  return Object.assign(define("pageRequest", {
    ...fields, pageIndex: Field.integer({ min: 1 }), pageSize: Field.integer({ min: 1 })
  }), metadata)
}

function cursorRequest<F extends InputFields>(fields: F, options?: PageOptions) {
  const metadata = pageOptions(fields, options)
  return Object.assign(define("cursorRequest", {
    ...fields, cursor: Field.text({ maxLength: 4096 }).optional(), pageSize: Field.integer({ min: 1 })
  }), metadata)
}

export const Request = Object.freeze(Object.assign(request, { page: pageRequest, cursorPage: cursorRequest }))

function response<F extends OutputFields>(fields: keyof F extends never ? never : F): Contract<"response", F, Values<F>>
function response(fields: AcceptanceFields): Acceptance
function response(fields: Fields) {
  if (Object.values(fields).some(field => isAuthenticationField(field.kind))) {
    checkAcceptance(fields)
    return define("codeResponse", fields)
  }
  if (!Object.keys(fields).length) throw new TypeError("响应不能为空，只需确认时省略 response")
  return define("response", fields)
}

function pageResponse<Row extends Contract<"response">>(row: Row) {
  return response({ list: Field.array(row), total: Field.int64() })
}

function cursorResponse<Row extends Contract<"response">>(row: Row) {
  return response({ list: Field.array(row), next: Field.text({ maxLength: 4096, nullable: true }) })
}

export const Response = Object.freeze(Object.assign(response, { page: pageResponse, cursorPage: cursorResponse }))
export type Page<Row> = { readonly list: readonly Row[], readonly total: bigint }
