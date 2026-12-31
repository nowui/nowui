import type { Contract, Page } from "./contracts.js"
import { encodeInput } from "./input.js"

type PageRequest = Contract<"pageRequest">
type Request = Contract<"request">
type Response = Contract<"response">

function query<Input extends PageRequest, Row extends Response>(definition: {
  request: Input
  response: { readonly row: Row }
  execute(input: InstanceType<Input>): Page<InstanceType<Row>>
}) {
  const { request, response } = definition
  return Object.freeze({
    kind: "query" as const, request, response,
    encodeInput(input: PageInput<InstanceType<Input>>) {
      return encodeInput(request, input)
    }
  })
}

function command<Input extends Request>(definition: {
  request: Input
  recovery: "receipt"
  execute(input: InstanceType<Input>): undefined
}) {
  const { request, recovery } = definition
  return Object.freeze({
    kind: "command" as const, request, recovery,
    encodeInput(input: InstanceType<Input>) {
      return encodeInput(request, input)
    }
  })
}

type Operation = ReturnType<typeof query> | ReturnType<typeof command>
type Members = readonly [Operation, ...Operation[]]

export class OperationGroup<Items extends Members = Members> {
  readonly #members: Readonly<Items>

  constructor(items: Items) {
    if (!items.length || new Set(items).size !== items.length) {
      throw new TypeError("操作集合必须非空且成员不能重复")
    }
    this.#members = Object.freeze(items)
    Object.freeze(this)
  }

  get members(): Readonly<Items> {
    return this.#members
  }
}

function operations<const Items extends Members>(items: Items): OperationGroup<Items> {
  return new OperationGroup(items)
}

export const api = Object.freeze({ query, command, operations })

type Selection = readonly [] | readonly [OperationGroup, ...OperationGroup[]]

export function application<const Groups extends Selection>(input: { operations: Groups }) {
  const selected = new Set<Operation>()
  for (const group of input.operations) {
    if (!(group instanceof OperationGroup)) throw new TypeError("应用只能选用模块公开的操作集合")
    for (const member of group.members) {
      if (selected.has(member)) throw new TypeError("同一操作只能选用一次")
      selected.add(member)
    }
  }
  return Object.freeze({ operations: Object.freeze(input.operations) })
}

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
