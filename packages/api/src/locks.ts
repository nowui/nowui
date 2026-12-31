import { Column } from "./fields.js"
import { data, plain } from "./wire.js"

// 候选键不能当作已持有的锁。只有执行器能在根事务中提供后者。
declare const candidate: unique symbol
declare const held: unique symbol
type Exclusive = { readonly [candidate]: true }
type Locked<Name extends string> = { readonly [K in Name]: { readonly [held]: K } }

// 当前只接受一个具名主键和一个具名映射。
type Single<Name extends string, Value> =
  [Name] extends [never] ? never :
  "" extends Name ? never :
  { [K in Name]: Exclude<Name, K> extends never ? Value : never }

export interface ParameterLock<Key extends string> {
  exclusive<Row extends Record<Key, string>>(
    keys: readonly (Row & Record<Exclude<keyof Row, Key>, never>)[]
  ): Exclusive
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

export type LockSelectors<Input, Name extends string> = Single<Name, (input: Input) => Exclusive>
export type LockedExecute<Input, Name extends string> = (input: Input, locked: Locked<Name>) => undefined

export function checkLocks(definition: object) {
  const selector = single(data(definition, "locks", "locks"), "locks")
  if (typeof selector !== "function") throw new TypeError("参数锁需要候选键映射")
}
