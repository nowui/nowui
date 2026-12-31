import { Column } from "./fields.js"
import { data, plain } from "./wire.js"

// 候选键不能当作已持有的锁。只有执行器能在根事务中提供后者。
declare const candidate: unique symbol
declare const held: unique symbol
type Exclusive<Key extends string> = { readonly [candidate]: Key }

// 仅用于类型检查。展开对象会丢失受保护的成员，不能复制出持锁凭据。
declare class Held<Key extends string> {
  private constructor()
  protected readonly [held]: Key
}

// 键名来自锁定义，槽名只用于根命令取参。同形锁的实际声明和资源由编译器核对。
export type Locked<L extends ParameterLock<string>> =
  L extends ParameterLock<infer Key> ? Held<Key> : never

// 当前只接受一个具名主键和一个具名映射。
type Single<Name extends string, Value> =
  [Name] extends [never] ? never :
  "" extends Name ? never :
  { [K in Name]: Exclude<Name, K> extends never ? Value : never }

export interface ParameterLock<Key extends string> {
  exclusive<Row extends Record<Key, string>>(
    keys: readonly (Row & Record<Exclude<keyof Row, Key>, never>)[]
  ): Exclusive<Key>
}

function single(value: unknown, path: string) {
  plain(value, path)
  const keys = Reflect.ownKeys(value)
  const name = keys[0]
  if (keys.length !== 1 || typeof name !== "string" || !name) throw new TypeError(path + " 需要一个具名声明")
  return data(value, name, path)
}

export function lock<Key extends string>(
  fields: Single<Key, Column<string, "primaryKey">>
): ParameterLock<Key> {
  const field = single(fields, "lock")
  if (!(field instanceof Column) || field.kind !== "primaryKey" || field.isOptional) {
    throw new TypeError("参数锁需要原模型的必填主键")
  }
  return Object.freeze({
    exclusive(): never {
      throw new Error("锁键仅供编译器分析，资源归属与加锁由 NowUI Server 核对")
    }
  })
}

export type LockSelectors<Input, Name extends string, Key extends string> =
  Single<Name, (input: Input) => Exclusive<Key>>
export type LockedExecute<Input, Name extends string, Key extends string> =
  (input: Input, locked: Readonly<Record<Name, Held<Key>>>) => undefined

export function checkLocks(definition: object) {
  const selector = single(data(definition, "locks", "locks"), "locks")
  if (typeof selector !== "function") throw new TypeError("参数锁需要候选键映射")
}
