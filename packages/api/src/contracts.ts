import { Field, version, type Column, type Fields, type Values } from "./fields.js"

type Role = "model" | "request" | "pageRequest" | "response"

export interface Contract<R extends Role, F extends Fields = Fields, Data extends object = object> {
  readonly role: R
  readonly fields: Readonly<F>
  new(): Data
}

function define<R extends Role, F extends Fields>(role: R, fields: F): Contract<R, F, Values<F>> {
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

type RequiredFields = Readonly<Record<string, Column<unknown>>>

export function Model<F extends RequiredFields>(fields: F) {
  if (Object.hasOwn(fields, "version")) throw new TypeError("不能覆盖系统版本字段")
  const keys = Object.values(fields).filter(field => field.rule.kind === "primaryKey")
  if (keys.length !== 1) throw new TypeError("模型必须声明一个主键")
  return define("model", { ...fields, version })
}

function request<F extends Fields>(fields: F) {
  return define("request", fields)
}

function pageRequest<F extends Fields>(fields: F) {
  if (Object.hasOwn(fields, "pageIndex") || Object.hasOwn(fields, "pageSize")) {
    throw new TypeError("不能覆盖公共分页字段")
  }
  return define("pageRequest", {
    ...fields,
    pageIndex: Field.integer({ min: 1 }),
    pageSize: Field.integer({ min: 1 })
  })
}

export const Request = Object.freeze(Object.assign(request, { page: pageRequest }))

function response<F extends RequiredFields>(fields: F) {
  return define("response", fields)
}

function pageResponse<Row extends Contract<"response">>(row: Row) {
  return Object.freeze({ row })
}

export const Response = Object.freeze(Object.assign(response, { page: pageResponse }))

export type Page<Row> = { readonly list: readonly Row[], readonly total: bigint }
