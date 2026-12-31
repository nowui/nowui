import type { Contract, Page } from "./contracts.js"
import type { Column, SortKey } from "./fields.js"

type Model = Contract<"model">
type Names<M extends Model> = keyof InstanceType<M> & keyof M["fields"]
type Key<M extends Model> = {
  readonly [K in Names<M> as M["fields"][K]["kind"] extends "primaryKey" ? K : never]: string
}
type Writable<M extends Model> = Exclude<Names<M>, keyof Key<M> | "version" | "createdAt" | "updatedAt">
type Defaulted<M extends Model> = {
  [K in Writable<M>]: M["fields"][K]["hasDefault"] extends true ? K : never
}[Writable<M>]

// 创建只有声明默认值的字段可缺省。修改只映射实际提供的字段。
type Initial<M extends Model> = Pick<InstanceType<M>, Exclude<Writable<M>, Defaulted<M>>> & {
  [K in Defaulted<M>]?: InstanceType<M>[K] | undefined
}
type Changes<M extends Model> = {
  [K in Writable<M>]?: InstanceType<M>[K] | undefined
}
// 可省略输入的读取类型包含 undefined，但显式给列写 undefined 没有合法值。
type Exact<T, Shape> = T & {
  [K in keyof T]: K extends keyof Shape ? ([T[K]] extends [undefined] ? never : T[K]) : never
}

type Preview<T> = { readonly list: readonly T[], readonly hasMore: boolean }
type CursorPage<T> = { readonly list: readonly T[], readonly next: string | null }
type List<T> = { list(): readonly T[] }

// 分组排序可以引用聚合定义，原模型上不会多出同名列。
declare const grouped: unique symbol
type Grouped = { readonly [grouped]: true }

interface Selection<Row, Output> {
  where(filter: (row: Row) => boolean): Filtered<Row, Output>
  wherePresent<T>(input: T | undefined, filter: (row: Row, value: T) => boolean): this
  whereExists<Child extends object>(link: Column<string | null, "reference">, filter: (child: Child) => boolean): this
  orderBy(key: (row: Row) => SortKey, direction: "asc" | "desc"): Ordered<Row, Output>
  groupBy(key: (row: Row) => SortKey): List<Output> & {
    orderBy(key: (row: Row & Grouped) => SortKey, direction: "asc" | "desc"): Ordered<Row & Grouped, Output> & List<Output>
  }
}

// 具体谓词能否证明唯一或有界，需要编译器沿语句检查。
interface Filtered<Row, Output> extends Selection<Row, Output>, List<Output> {
  one(): Output | null
  orderBy(key: (row: Row) => SortKey, direction: "asc" | "desc"): Ordered<Row, Output> & List<Output>
}

interface Ordered<Row, Output> {
  orderBy(key: (row: Row) => SortKey, direction: "asc" | "desc"): this
  limit(size: number): List<Output>
  page(pageIndex: number, pageSize: number): Page<Output>
  cursorPage(cursor: string | undefined, pageSize: number): CursorPage<Output>
  takePer<K extends SortKey>(key: (row: Row) => K, size: number): ReadonlyMap<K, Preview<Output>>
}

interface Insert<M extends Model, Item> {
  values<Row extends Initial<M>>(map: (item: Readonly<Item>, key: Key<M>) => Exact<Row, Initial<M>>): {
    execute(): readonly { readonly item: Readonly<Item>, readonly key: Key<M> }[]
  }
}

interface Match<M extends Model, Item> {
  where(match: (item: Readonly<Item>, row: InstanceType<M>) => boolean): { execute(): void }
}

interface Update<M extends Model, Item> {
  set<Patch extends Changes<M>>(map: (item: Readonly<Item>) =>
    keyof Patch extends never ? never : Exact<Patch, Changes<M>>): Match<M, Item>
}

interface Database {
  select<Output extends Contract<"response">>(output: Output): {
    from<M extends Model>(source: M): Selection<InstanceType<M>, InstanceType<Output>>
  }
  value<T>(row: object, field: Column<T, "via">): T
  value<T>(row: Grouped, field: Column<T, "count" | "sum" | "min" | "max">): T
  insert<M extends Model, Item extends object>(source: M, items: readonly Item[]): Insert<M, Item>
  update<M extends Model, Item extends object>(source: M, items: readonly Item[]): Update<M, Item>
  delete<M extends Model, Item extends object>(source: M, items: readonly Item[]): Match<M, Item>
}

function requiresServer(): never {
  throw new Error("db 仅供编译器分析，数据库操作由 NowUI Server 执行")
}

export const db: Database = Object.freeze({
  select: requiresServer,
  value: requiresServer,
  insert: requiresServer,
  update: requiresServer,
  delete: requiresServer
})
