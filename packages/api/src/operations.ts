import type { DateOnly, Decimal, Instant, LocalDateTime, TimeOnly } from "@nowui/core"
import type { Rule } from "./fields.js"
import { branchArrays, decodeOutput, encodeInput, type Input, type Output } from "./input.js"

type Kind = "query" | "command"
type Recovery = "receipt" | undefined
type Errors = readonly string[]
type ExactValue = DateOnly | Decimal | Instant | LocalDateTime | TimeOnly

// 展开模块私有的命名合同，只让消费方看到公开的只读值和精确类型。
type Public<T> = T extends ExactValue ? T : T extends object
  ? { readonly [K in keyof T]: Public<T[K]> } : T

type Args<R> = R extends Input ? [input: InstanceType<R>] : []
type Submitted<R> = R extends Input
  ? R["role"] extends "pageRequest" | "cursorRequest"
    ? Omit<InstanceType<R>, "pageIndex" | "pageSize"> &
        Partial<Pick<InstanceType<R>, Extract<keyof InstanceType<R>, "pageIndex" | "pageSize">>>
    : InstanceType<R>
  : Readonly<Record<string, never>>

export class Operation<K extends Kind = Kind, I = unknown, O = unknown,
    E extends Errors = Errors, R extends Recovery = Recovery> {
  readonly kind: K
  readonly errors: Readonly<E>
  readonly recovery: R
  readonly #input: Input | undefined
  readonly #branchArrays: readonly Rule[]
  readonly #output: Output | undefined

  constructor(kind: K, input: Input | undefined, output: Output | undefined, errors: E, recovery: R) {
    if (new Set(errors).size !== errors.length || errors.some(code => !/^[A-Z][A-Z0-9_]*$/.test(code))) {
      throw new TypeError("操作错误码必须合法且不能重复")
    }
    this.kind = kind
    this.#input = input
    this.#branchArrays = kind === "command" && input && !output && !recovery ? branchArrays(input) : []
    this.#output = output
    this.errors = Object.freeze(errors)
    this.recovery = recovery
    Object.freeze(this)
  }

  encodeInput(input: I): string {
    return encodeInput(this.kind, this.#input, input, this.#branchArrays)
  }

  decodeOutput(body: string): O {
    return decodeOutput(this.#output, body) as O
  }
}

type Declaration<Req, E, R = undefined> = {
  request?: Req
  errors?: E
  recovery?: R
}

function query<Res extends Output, Req extends Input | undefined = undefined, const E extends Errors = readonly []>(
  definition: Declaration<Req, E> & {
    response: Res
    execute(...args: Args<NoInfer<Req>>): InstanceType<NoInfer<Res>>
  }
): Operation<"query", Public<Submitted<Req>>, Public<InstanceType<Res>>, E, undefined>
function query(definition: Declaration<Input, Errors> & { response: Output, execute: unknown }): Operation {
  if (!definition.response) throw new TypeError("查询必须声明响应")
  return new Operation("query", definition.request, definition.response, definition.errors ?? [], undefined)
}

function command<Req extends Input | undefined = undefined, const E extends Errors = readonly [], R extends Recovery = undefined>(
  definition: Declaration<Req, E, R> & {
    response?: never
    execute(...args: Args<NoInfer<Req>>): undefined
  }
): Operation<"command", Public<Submitted<Req>>, void, E, R>
function command<Res extends Output, Req extends Input | undefined = undefined,
    const E extends Errors = readonly [], R extends Recovery = undefined>(
  definition: Declaration<Req, E, R> & {
    response: Res
    execute(...args: Args<NoInfer<Req>>): InstanceType<NoInfer<Res>>
  }
): Operation<"command", Public<Submitted<Req>>, Public<InstanceType<Res>>, E, R>
function command(definition: Declaration<Input, Errors, Recovery> & { response?: Output, execute: unknown }): Operation {
  return new Operation("command", definition.request, definition.response, definition.errors ?? [], definition.recovery)
}

function fail(code: string): never {
  throw new Error(code)
}

type Members = readonly [Operation, ...Operation[]]

export class OperationGroup<Items extends Members = Members> {
  readonly #members: Readonly<Items>

  constructor(items: Items) {
    if (!items.length || new Set(items).size !== items.length || items.some(item => !(item instanceof Operation))) {
      throw new TypeError("操作集合必须非空且操作不能重复")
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

export const api = Object.freeze({ query, command, operations, fail })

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

type FrameworkError = "INVALID_INPUT" | "FORBIDDEN" | "CONFLICT" | "BUILD_MISMATCH" | "LIMIT" |
  "OVERLOADED" | "CANCELLED" | "COMMIT_UNKNOWN" | "EXECUTION_FAILED"

export type InputOf<Op extends Operation> = Parameters<Op["encodeInput"]>[0]
export type OutputOf<Op extends Operation> = ReturnType<Op["decodeOutput"]>
export type ErrorOf<Op extends Operation> = { readonly code: FrameworkError | Op["errors"][number] }
