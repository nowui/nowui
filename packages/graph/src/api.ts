import type { Declaration, SourceSpan } from "@nowui/compiler"
import { assembly, checkSelection, type AssemblySite } from "./assembly.js"
import { count, flag, list, location, record, text } from "./evidence.js"
import { maxRoots, page, spanKey } from "./locations.js"
import { protection } from "./protection.js"
import { collectRecords, execution } from "./trace.js"

export interface ApiQuery {
  revision: string
  buildId: string
  targetDigest?: string
  roots: readonly ((
    | { operationId: string; traceId?: string }
    | { moduleId: string }
    | { modelId: string; verificationId?: string }
    | { span: SourceSpan }
  ) & { offset?: number })[]
}

interface FieldOrigin extends Declaration {
  moduleId: string
  modelId: string
  model: string
  column: string
  kind: string
  nullable: boolean
  references: string | null
}

interface OperationOrigin extends Declaration {
  moduleId: string
  kind: "query" | "command"
  model: Declaration & { moduleId: string; table: string }
  execute: SourceSpan
}

/** 每条关系指向本次 IR 的使用位置，权限用途只描述执行所需的条件。 */
export interface ApiUse {
  role: "read" | "filter" | "order" | "write" | "key" | "version"
  path: string
  span: SourceSpan
  field: FieldOrigin
  reference?: SourceSpan
  join?: { from: FieldOrigin; to: FieldOrigin }
  input?: { name: string; span: SourceSpan }
  output?: string
  operator?: string
  direction?: string
}

type Site =
  | AssemblySite
  | { role: "application"; id: string; span: SourceSpan }
  | { role: "model"; declaration: OperationOrigin["model"] }
  | { role: "field"; declaration: FieldOrigin }
  | { role: "operation" | "execute" | "source" | "page" | "batch"; operation: OperationOrigin }
  | { role: "use"; operation: OperationOrigin; use: ApiUse }

function declaration(value: Record<string, unknown>): Declaration {
  return { id: text(value.id), name: text(value.name), span: location(value.span) }
}

function input(value: Record<string, unknown>) {
  return { name: text(value.input), span: location(value.inputSpan) }
}

function model(value: Record<string, unknown>) {
  const origin = { ...declaration(value), moduleId: text(value.moduleId), table: text(value.table) }
  const fields = new Map<string, FieldOrigin>()
  let key: FieldOrigin | undefined
  for (const item of list(value.fields)) {
    const data = record(item)
    const field = {
      ...declaration(data), moduleId: origin.moduleId, modelId: origin.id, model: origin.name,
      column: text(data.column), kind: text(data.kind), nullable: flag(data.nullable),
      references: data.references === null ? null : text(data.references),
    }
    if (fields.has(field.name)) throw new Error("模型中的字段名重复")
    fields.set(field.name, field)
    if (data.kind === "primaryKey") key = field
  }
  return { origin, fields, key }
}

function required<T>(value: T | undefined): T {
  if (!value) throw new Error("当前计划无法定位所引用的模型或字段")
  return value
}

function operation(value: Record<string, unknown>, models: Map<string, ReturnType<typeof model>>) {
  const action = record(value.action)
  const base = required(models.get(text(action.model)))
  const kind = action.kind
  if (kind !== "query" && kind !== "command") throw new Error("无法解释此操作种类")
  const origin: OperationOrigin = {
    ...declaration(value), moduleId: text(value.moduleId), kind, model: base.origin, execute: location(value.execute),
  }
  const uses: ApiUse[] = []
  if (kind === "command") {
    function assign(raw: unknown, role: "key" | "version" | "write", path: string) {
      const item = record(raw)
      uses.push({
        role, path, span: location(item.span), input: input(item),
        field: required(base.fields.get(text(item.field))),
      })
    }
    assign(action.key, "key", "action.key")
    assign(action.version, "version", "action.version")
    list(action.set).forEach((item, i) => assign(item, "write", `action.set[${i}]`))
    const batch = {
      span: location(action.span), items: text(action.items), minItems: count(action.minItems),
      maxItems: count(action.maxItems), recovery: text(action.recovery),
    }
    return { origin, uses, batch }
  }

  // 展示、按需筛选和排序各保留一次使用，关联两侧的键都需要 join 权限。
  function read(raw: unknown, role: "read" | "filter" | "order", path: string) {
    const item = record(raw)
    const ref = record(item.field)
    const target = required(models.get(text(ref.model)))
    const use: ApiUse = {
      role, path, span: location(item.span), reference: location(ref.span),
      field: required(target.fields.get(text(ref.field))),
    }
    if (ref.via != null) {
      use.join = { from: required(base.fields.get(text(ref.via))), to: required(target.key) }
      if (use.join.from.references !== target.origin.name) throw new Error("关联目标与外键引用不符")
    } else if (target !== base) throw new Error("跨模型读取缺少关联依据")
    if (role === "read") use.output = text(item.name)
    if (role === "filter") {
      use.input = input(item)
      use.operator = text(item.operator)
    }
    if (role === "order") use.direction = text(item.direction)
    uses.push(use)
  }
  list(action.projection).forEach((item, i) => read(item, "read", `action.projection[${i}]`))
  list(action.filters).forEach((item, i) => read(item, "filter", `action.filters[${i}]`))
  list(action.orderBy).forEach((item, i) => read(item, "order", `action.orderBy[${i}]`))
  const pagination = record(action.page)
  const paging = {
    span: location(pagination.span), defaultPageSize: count(pagination.defaultPageSize),
    maxPageSize: count(pagination.maxPageSize),
  }
  return { origin, uses, paging }
}

/** 一份已获准读取的 ApiPlan 对应一个索引。无需加载业务代码或访问数据库。 */
export class ApiGraph {
  readonly #revision: string
  readonly #buildId: string
  readonly #maxRequestBytes: number
  readonly #assembly: ReturnType<typeof assembly>
  readonly #models = new Map<string, ReturnType<typeof model>>()
  readonly #dependencies = new Map<string, ReturnType<typeof model>[]>()
  readonly #operations = new Map<string, ReturnType<typeof operation>>()
  readonly #positions = new Map<string, Site[]>()

  constructor(plan: unknown) {
    const data = record(plan)
    this.#revision = text(data.revision)
    this.#buildId = text(data.buildId)
    this.#maxRequestBytes = count(data.maxRequestBytes)
    this.#assembly = assembly(data.assembly, (site, ...spans) => this.#bind(site, ...spans))
    const { application } = this.#assembly.context
    this.#bind({ role: "application", ...application }, application.span)
    const byModule = new Map<string, Map<string, ReturnType<typeof model>>>()
    for (const raw of list(data.models)) {
      const entry = model(record(raw))
      if (this.#models.has(entry.origin.id)) throw new Error("模型身份重复")
      this.#models.set(entry.origin.id, entry)
      const { moduleId } = entry.origin
      if (!this.#assembly.modules.has(moduleId)) throw new Error("模型所属的包未出现在计划中")
      const models = byModule.get(moduleId) ?? new Map<string, ReturnType<typeof model>>()
      byModule.set(moduleId, models)
      if (models.has(entry.origin.name)) throw new Error("计划中的模型名称重复")
      models.set(entry.origin.name, entry)
      this.#bind({ role: "model", declaration: entry.origin }, entry.origin.span)
      for (const field of entry.fields.values()) {
        this.#bind({ role: "field", declaration: field }, field.span)
      }
    }

    for (const raw of list(data.operations)) {
      const data = record(raw)
      const models = required(byModule.get(text(data.moduleId)))
      const entry = operation(data, models)
      const op = entry.origin
      checkSelection(this.#assembly.members.get(op.id), op)
      if (this.#operations.has(op.id)) throw new Error("计划中的操作身份重复")
      this.#operations.set(op.id, entry)
      const base = required(models.get(op.model.name))
      const dependencies = new Set([base])
      for (const use of entry.uses) dependencies.add(required(models.get(use.field.model)))
      if (op.kind === "command") {
        for (const field of base.fields.values()) {
          if (field.references) dependencies.add(required(models.get(field.references)))
        }
      }
      this.#dependencies.set(op.id, [...dependencies])
      this.#bind({ role: "operation", operation: op }, op.span)
      this.#bind({ role: "execute", operation: op }, op.execute)
      this.#bind({ role: "source", operation: op }, op.model.span)
      if (entry.paging) this.#bind({ role: "page", operation: op }, entry.paging.span)
      if (entry.batch) this.#bind({ role: "batch", operation: op }, entry.batch.span)
      for (const use of entry.uses) {
        this.#bind({ role: "use", operation: op, use }, use.span, use.field.span,
          use.reference, use.input?.span, use.join?.from.span, use.join?.to.span)
      }
    }
    for (const { group, member } of this.#assembly.members.values()) {
      if (group.selectedAt && !this.#operations.has(member.id)) throw new Error("已选用的操作缺少执行计划")
    }
  }

  #bind(site: Site, ...spans: (SourceSpan | undefined)[]) {
    // 同一条关系的两个端点可能重合，两个独立使用点不能相互去重。
    const keys = new Set<string>()
    for (const span of spans) if (span) keys.add(spanKey(span))
    for (const key of keys) {
      const sites = this.#positions.get(key)
      if (sites) sites.push(site)
      else this.#positions.set(key, [site])
    }
  }

  query({ revision, buildId, targetDigest, roots }: ApiQuery, traces: Iterable<unknown> = [], reports: Iterable<unknown> = []) {
    if (!Array.isArray(roots) || !roots.length || roots.length > maxRoots) {
      throw new RangeError(`一次查询需要 1 到 ${maxRoots} 个起点`)
    }
    const wanted = new Set<string>()
    const verifications = new Set<string>()
    if (text(revision) === this.#revision && text(buildId) === this.#buildId) {
      for (const root of roots) {
        const keys = ["operationId", "span", "moduleId", "modelId"]
        if (keys.filter(key => key in root).length !== 1 || "traceId" in root && !("operationId" in root) ||
          "verificationId" in root && !("modelId" in root)) throw new Error("请指定一个操作、模型、包或源码位置")
        if ("traceId" in root && this.#operations.has(root.operationId)) wanted.add(text(root.traceId))
        if ("verificationId" in root && this.#models.has(root.modelId)) verifications.add(text(root.verificationId))
      }
    }
    const records = collectRecords("traceId", wanted, traces)
    for (const trace of records.values()) {
      if (trace?.buildId === buildId && trace.verificationId !== undefined) verifications.add(text(trace.verificationId))
    }
    const checks = collectRecords("verificationId", verifications, reports)
    const results = roots.map((root: ApiQuery["roots"][number]) => {
      if (revision !== this.#revision) return { kind: "gap" as const, reason: "revision-mismatch" }
      if (buildId !== this.#buildId) return { kind: "gap" as const, reason: "build-mismatch" }
      const offset = root.offset ?? 0
      if ("modelId" in root) {
        const entry = this.#models.get(text(root.modelId))
        if (!entry) return { kind: "gap" as const, reason: "model-not-found" }
        const { items, next } = page([...entry.fields.values()], offset)
        const id = root.verificationId
        const verified = id ? protection(buildId, targetDigest, id, checks.get(id), [entry])
          : { kind: "gap" as const, reason: "static-only" }
        return { kind: "model" as const, origin: entry.origin, fields: items, protection: verified, ...next }
      }
      if ("moduleId" in root) {
        const entry = this.#assembly.modules.get(text(root.moduleId))
        if (!entry) return { kind: "gap" as const, reason: "module-not-found" }
        const { items, next } = page(entry.sites, offset)
        return { kind: "module" as const, module: entry.owner, sites: items, ...next }
      }
      if ("span" in root) {
        const sites = this.#positions.get(spanKey(root.span))
        if (!sites) return { kind: "gap" as const, reason: "span-not-found" }
        const { items, next } = page(sites, offset)
        return { kind: "sites" as const, sites: items, ...next }
      }
      const membership = this.#assembly.members.get(text(root.operationId))
      if (!membership) return { kind: "gap" as const, reason: "operation-not-found" }
      if (!membership.group.selectedAt) {
        return { kind: "declaration" as const, membership, execution: { kind: "gap" as const, reason: "not-selected" } }
      }
      const entry = required(this.#operations.get(root.operationId))
      const { items, next } = page(entry.uses, offset)
      const observed = root.traceId
        ? execution(entry, buildId, records.get(root.traceId))
        : { kind: "gap" as const, reason: "no-trace-requested" }
      const id = observed.kind === "execution" && observed.verificationId
      const verified = id ? protection(buildId, targetDigest, id, checks.get(id),
        required(this.#dependencies.get(entry.origin.id)), { operationId: entry.origin.id, sqlCount: observed.sqlCount })
        : { kind: "gap" as const, reason: root.traceId ? "verification-unavailable" : "static-only" }
      return {
        kind: "operation" as const, membership, ...entry, uses: items,
        execution: observed, protection: verified, ...next,
      }
    })
    return structuredClone({
      revision: this.#revision, buildId: this.#buildId, maxRequestBytes: this.#maxRequestBytes,
      assembly: this.#assembly.context, coverage: "provided-plan", authorization: "requirements-only", results,
    })
  }
}
