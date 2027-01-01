import type { DateOnly, Decimal, Instant, LocalDateTime, TimeOnly } from "@nowui/core"
import { checkPublicCommand, type Acceptance, type LoginRequest, type PhoneRequest } from "./authentication.js"
import type { Contract } from "./contracts.js"
import { type commandErrors, isDeclaredError } from "./error-codes.js"
import type { Rule } from "./fields.js"
import { branchArrays, decodeOutput, encodeInput, type Input, type Output } from "./input.js"
import { checkLocks, type LockedExecute, type LockSelectors } from "./locks.js"
import type { queryErrors } from "./wire.js"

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
  readonly #output: Output | Acceptance | undefined
  declare readonly access?: "public"

  constructor(kind: K, input: Input | undefined, output: Output | Acceptance | undefined, errors: E, recovery: R, access?: "public") {
    if (input && !["request", "pageRequest", "cursorRequest"].includes(input.role)) throw new TypeError("需要请求合同")
    if (access) this.access = access
    if (output && output.role !== "response" && !(access && output.role === "codeResponse")) throw new TypeError("需要响应合同")
    if (!Array.isArray(errors) || new Set(errors).size !== errors.length) {
      throw new TypeError("操作错误码必须是无重复项的数组")
    }
    for (const code of errors) checkCode(code)
    this.kind = kind
    this.#input = input
    this.#branchArrays = kind === "command" && input && !output && !recovery ? branchArrays(input) : []
    this.#output = output
    this.errors = Object.freeze(errors)
    this.recovery = recovery
    Object.freeze(this)
  }

  encodeInput(input: I): string {
    if (this.access) throw new TypeError("认证命令不能使用普通输入编码")
    return encodeInput(this.kind, this.#input, input, this.#branchArrays)
  }

  decodeOutput(body: string): O {
    return decodeOutput(this.#output, body) as O
  }
}

type Declaration<Req, E, R = undefined> = {
  access?: never
  request?: Req
  errors?: E
  recovery?: R
  locks?: never
}

function query<Res extends Output, Req extends Input | undefined = undefined, const E extends Errors = readonly []>(
  definition: Declaration<Req, E> & {
    response: Res
    execute(...args: Args<NoInfer<Req>>): InstanceType<NoInfer<Res>>
  }
): Operation<"query", Public<Submitted<Req>>, Public<InstanceType<Res>>, E, undefined>
function query(definition: Declaration<Input, Errors> & { response: Output, execute: unknown }): Operation {
  if ("access" in definition) throw new TypeError("查询不能声明认证入口")
  if ("locks" in definition) throw new TypeError("查询不能声明锁")
  if (!definition.response) throw new TypeError("查询必须声明响应")
  const { errors = [] } = definition
  return new Operation("query", definition.request, definition.response, errors, undefined)
}

type AuthenticationCommand<Req> = {
  access: "public"
  request: Req
  locks?: never
  recovery?: never
  errors?: never
}

function command<Req extends LoginRequest>(
  definition: AuthenticationCommand<Req> & {
    response?: never
    execute(input: InstanceType<NoInfer<Req>>): undefined
  }
): Operation<"command", Public<InstanceType<Req>>, void, readonly [], undefined>
function command(
  definition: AuthenticationCommand<PhoneRequest> & {
    response: Acceptance
    execute(input: InstanceType<PhoneRequest>): InstanceType<Acceptance>
  }
): Operation<"command", InstanceType<PhoneRequest>, InstanceType<Acceptance>, readonly [], undefined>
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
// Run 只检查形参数量。输入由 request 推导，锁键在映射返回后才确定。
function command<Req extends Contract<"request">, Name extends string, Key extends string,
    Run extends (input: never, locked: never) => undefined, const E extends Errors = readonly []>(
  definition: {
    access?: never
    request: Req
    locks: LockSelectors<InstanceType<NoInfer<Req>>, Name, Key>
    response?: never
    recovery?: never
    errors?: E
    execute: LockedExecute<InstanceType<NoInfer<Req>>, NoInfer<Name>, NoInfer<Key>> & Run
  } & (Parameters<Run>["length"] extends 2 ? unknown : never)
): Operation<"command", Public<Submitted<Req>>, void, E, undefined>
function command(definition: {
  access?: "public", request?: Input | LoginRequest, response?: Output | Acceptance,
  errors?: Errors, recovery?: Recovery, locks?: unknown, execute: unknown
}): Operation {
  const { request, response } = definition
  if ("access" in definition) {
    if (definition.access !== "public" || "locks" in definition || "recovery" in definition || "errors" in definition) {
      throw new TypeError("认证命令不支持普通锁、回执或附加错误")
    }
    checkPublicCommand(request, response)
    // 仅保留声明，具名调用及实际来源由编译器核对。秘密不进入通用编码器。
    return new Operation("command", undefined, response, [], undefined, "public")
  }
  if (request?.role === "loginRequest" || response?.role === "codeResponse") {
    throw new TypeError("认证合同只能用于公开认证命令")
  }
  if ("locks" in definition) {
    if (definition.request?.role !== "request" || "response" in definition || "recovery" in definition) {
      throw new TypeError("参数锁仅支持有输入、无结果、无回执的命令")
    }
    checkLocks(definition)
  }
  const { errors = [] } = definition
  return new Operation("command", request, response, errors, definition.recovery)
}

function checkCode(code: string) {
  if (!isDeclaredError(code)) {
    throw new TypeError("操作错误码须为 1 至 63 个大写字母、数字或下划线，以字母开头且不能使用框架保留码")
  }
}

function fail(code: string): never {
  checkCode(code)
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

type FrameworkError<K extends Kind> = K extends "command" ? keyof typeof commandErrors : keyof typeof queryErrors
type ExtraError<E extends string> = string extends E ? never : Exclude<E, keyof typeof commandErrors | "CANCELLED">

export type InputOf<Op extends Operation> = Parameters<Op["encodeInput"]>[0]
export type OutputOf<Op extends Operation> = ReturnType<Op["decodeOutput"]>
export type ErrorOf<Op extends Operation> = {
  readonly code: FrameworkError<Op["kind"]> | ExtraError<Op["errors"][number]>
}
