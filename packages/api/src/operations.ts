import type { DateOnly, Decimal, Instant, LocalDateTime, TimeOnly } from "@nowui/core"
import { checkAuthentication, type Acceptance, type LoginRequest, type PhoneRequest } from "./authentication.js"
import type { Contract } from "./contracts.js"
import { type commandErrors, isDeclaredError } from "./error-codes.js"
import { isAuthenticationField, type Rule } from "./fields.js"
import { branchArrays, decodeOutput, encodeInput, type Input, type Output } from "./input.js"
import { checkLocks, type LockedExecute, type LockSelectors } from "./locks.js"
import { data, type queryErrors } from "./wire.js"

type Kind = "query" | "command"
type Access = "public" | "authenticated"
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
  readonly #authentication: boolean
  declare readonly access?: Access

  constructor(kind: K, input: Input | LoginRequest | undefined, output: Output | Acceptance | undefined,
      errors: E, recovery: R, access?: Access) {
    if (access !== undefined) this.access = access
    this.#authentication = input?.role === "loginRequest" || output?.role === "codeResponse"
    if (this.#authentication) {
      if (kind !== "command" || access !== "public" || recovery !== undefined || errors.length) {
        throw new TypeError("认证合同只能用于公开认证命令")
      }
      checkAuthentication(input, output)
    } else {
      if (input && !["request", "pageRequest", "cursorRequest"].includes(input.role)) throw new TypeError("需要请求合同")
      if (output && output.role !== "response") throw new TypeError("需要响应合同")
      for (const contract of [input, output]) {
        if (contract && Object.values(contract.fields).some(field => isAuthenticationField(field.kind))) {
          throw new TypeError("普通操作不能复用认证字段")
        }
      }
    }
    if (!Array.isArray(errors) || new Set(errors).size !== errors.length) {
      throw new TypeError("操作错误码必须是无重复项的数组")
    }
    for (const code of errors) checkCode(code)
    this.kind = kind
    this.#input = input?.role === "loginRequest" ? undefined : input
    this.#branchArrays = kind === "command" && this.#input && !output && !recovery ? branchArrays(this.#input) : []
    this.#output = output
    this.errors = Object.freeze(errors)
    this.recovery = recovery
    Object.freeze(this)
  }

  encodeInput(input: I): string {
    if (this.#authentication) throw new TypeError("认证命令不能使用普通输入编码")
    return encodeInput(this.kind, this.#input, input, this.#branchArrays)
  }

  decodeOutput(body: string): O {
    return decodeOutput(this.#output, body) as O
  }
}

// 缺省保留登录和操作授权。只有声明自身给出的两种例外被记录。
function accessOf(definition: object): Access | undefined {
  if (!("access" in definition)) return undefined
  const access = data(definition, "access", "access")
  if (access !== "public" && access !== "authenticated") throw new TypeError("不支持的访问级别")
  return access
}

type Declaration<Req, E, R = undefined> = {
  access?: Access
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
  const access = accessOf(definition)
  if ("locks" in definition) throw new TypeError("查询不能声明锁")
  const { request, response, errors = [] } = definition
  if (!response) throw new TypeError("查询必须声明响应")
  return new Operation("query", request, response, errors, undefined, access)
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
  access?: Access, request?: Input | LoginRequest, response?: Output | Acceptance,
  errors?: Errors, recovery?: Recovery, locks?: unknown, execute: unknown
}): Operation {
  const access = accessOf(definition)
  const { request, response } = definition
  if (request?.role === "loginRequest" || response?.role === "codeResponse") {
    if ("locks" in definition || "recovery" in definition || "errors" in definition) {
      throw new TypeError("认证命令不支持普通锁、回执或附加错误")
    }
  }
  if ("locks" in definition) {
    if (access || request?.role !== "request" || "response" in definition || "recovery" in definition) {
      throw new TypeError("参数锁仅支持有输入、无结果、无回执的命令")
    }
    checkLocks(definition)
  }
  const { errors = [] } = definition
  return new Operation("command", request, response, errors, definition.recovery, access)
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
