import type { Contract, Page } from "./contracts.js"
import type { Column } from "./fields.js"

type Model = Contract<"model">

interface Selection<Row, Output> {
  wherePresent<T>(input: T | undefined, filter: (row: Row, value: T) => boolean): this
  orderBy(key: (row: Row) => string | number | bigint, direction: "asc" | "desc"): this
  page(pageIndex: number, pageSize: number): Page<Output>
}

// 直接映射的可选列读出时可能为 undefined。编译器检查来源和实际缺项。
type Changes<M extends Model> = {
  [K in keyof InstanceType<M> & keyof M["fields"] as
    M["fields"][K]["rule"]["kind"] extends "primaryKey" | "version" | "reference" ? never : K]?:
      InstanceType<M>[K] | undefined
}

interface Update<M extends Model, Item> {
  set<Patch extends Changes<M>>(map: (item: Item) =>
    Patch & Record<Exclude<keyof Patch, keyof Changes<M>>, never>
  ): {
    where(match: (item: Item, row: InstanceType<M>) => boolean): { execute(): void }
  }
}

interface Database {
  select<Output extends Contract<"response">>(output: Output): {
    from<M extends Model>(source: M): Selection<InstanceType<M>, InstanceType<Output>>
  }
  value<T>(row: object, field: Column<T, "via">): T
  update<M extends Model, Item extends object>(source: M, items: readonly Item[]): Update<M, Item>
}

function requiresServer(): never {
  throw new Error("db 仅供编译器分析，数据库操作由 NowUI Server 执行")
}

export const db: Database = Object.freeze({
  select: requiresServer,
  value: requiresServer,
  update: requiresServer
})
