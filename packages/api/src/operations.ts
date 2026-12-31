import type { Contract, Page } from "./contracts.js"

type PageRequest = Contract<"pageRequest">
type Request = Contract<"request">
type Response = Contract<"response">

function query<Input extends PageRequest, Row extends Response>(definition: {
  request: Input
  response: { readonly row: Row }
  execute(input: InstanceType<Input>): Page<InstanceType<Row>>
}) {
  const { request, response } = definition
  return Object.freeze({ kind: "query" as const, request, response })
}

function command<Input extends Request>(definition: {
  request: Input
  recovery: "receipt"
  execute(input: InstanceType<Input>): undefined
}) {
  const { request, recovery } = definition
  return Object.freeze({ kind: "command" as const, request, recovery })
}

export const api = Object.freeze({ query, command })

type Operation = ReturnType<typeof query> | ReturnType<typeof command>
type PageInput<T> = Omit<T, "pageIndex" | "pageSize"> & {
  readonly pageIndex?: number
  readonly pageSize?: number
}

export type InputOf<Op extends Operation> = Op extends { kind: "query" }
  ? PageInput<InstanceType<Op["request"]>>
  : InstanceType<Op["request"]>

export type OutputOf<Op extends Operation> = Op extends { response: { row: infer Row extends Response } }
  ? Page<InstanceType<Row>>
  : void
