import { createHash } from "node:crypto"
import { list, only, record, text } from "./evidence.js"
import { commandInputs } from "./candidate-command.js"
import { aggregateSources, groupedSources, type CandidateSource } from "./candidate-grouped.js"
import { integerRange } from "./constraints.js"
import { commandErrors, queryErrors } from "./error-codes.js"
import { digest } from "./locations.js"
import type { ApiUse, model, operation } from "./operation.js"

export interface CandidateRoot {
  consumerProjectId: string
  target: string
  candidateId: string
}

export type CandidateProjection = CandidateRoot & ReturnType<typeof link> & {
  providerApplicationId: string
  status: "candidate-only"
}

type Models = ReadonlyMap<string, ReturnType<typeof model>>

// 原声明允许换序，候选按 Rust 的 UTF-8 字节序严格递增。直接核对本字段已登记的键。
function checkEnum(use: ApiUse, raw: unknown, models: Models) {
  const { modelId, id } = use.field
  const declared = models.get(modelId)?.details.get(id)?.enumValues
  const values = list(raw)
  if (!declared || declared.size !== values.length) throw new Error("候选枚举值域与来源字段不符")
  let previous: Buffer | undefined
  for (const key of values) {
    if (typeof key !== "string" || !declared.has(key)) throw new Error("候选枚举键不属于来源字段")
    const bytes = Buffer.from(key)
    if (previous && Buffer.compare(previous, bytes) >= 0) throw new Error("候选枚举键重复或顺序不符")
    previous = bytes
  }
}

// 同一个币种允许被多个金额共用。按同版投影路径和原字段核对公开别名，不依赖声明先后。
function checkDecimal(use: ApiUse, item: Record<string, unknown>, currency?: ApiUse) {
  const spec = use.field.decimal
  if (!spec || (use.role !== "read" && use.role !== "write") || use.join ||
    item.precision !== spec.precision || item.scale !== spec.scale) {
    throw new Error("小数候选须直接对应原列并保留总位数和小数位数")
  }
  const keys = ["name", "kind", "nullable", "precision", "scale"]
  if (spec.currency) {
    keys.push("currency")
    if (!currency || currency.join || currency.field.id !== spec.currency.fieldId || currency.role !== use.role) {
      throw new Error("金额候选须引用同一行原币种的唯一公开别名")
    }
    if (use.role === "read" && (use.currencyPaths?.length !== 1 || use.currencyPaths[0] !== currency.path)) {
      throw new Error("金额候选须对应唯一的币种投影")
    }
    if (use.role === "write" && (use.currencyRead?.field !== currency.field || use.field.nullable)) {
      throw new Error("金额候选缺少原币种读取依据或使用了可空金额")
    }
  }
  if (Object.keys(item).some(key => !keys.includes(key))) throw new Error("小数候选含多余字段")
}

// 请求限制只影响这一处筛选。相同字段的返回投影仍按原声明核对。
function checkField(use: ApiUse, item: Record<string, unknown>, models: Models, currency?: ApiUse) {
  const field = use.field
  const local = use.inputConstraint
  if ("default" in item || "createDefault" in item) throw new Error("候选字段不能携带创建默认值")
  // 投影或筛选都只用本行的外键值。targetKey 能定位声明，不授予目标表读取权。
  if (field.kind === "reference" && (!field.targetKey || use.join || !["read", "filter"].includes(use.role))) {
    throw new Error("候选外键须直接使用原行字段并能定位目标主键")
  }
  const kind = field.kind === "primaryKey" || field.kind === "reference" ? "uuid" :
    field.system?.valueKind === "instant" ? "instant" : field.kind
  if (item.kind !== kind || item.nullable !== (local?.nullable ?? field.nullable)) {
    throw new Error("候选与来源字段类型或可空性不符")
  }
  if (use.role === "read" && "optional" in item) throw new Error("候选输出字段不能省略")
  if (kind === "decimal") return checkDecimal(use, item, currency)
  if ("precision" in item || "scale" in item || "currency" in item) throw new Error("只有小数候选能声明精度和币种")
  if ((kind === "instant" || kind === "currency") && use.join) throw new Error("瞬时值和币种候选须直接读取原行")
  if (["uuid", "instant", "dateOnly", "timeOnly", "localDateTime", "currency", "version"].includes(kind)) {
    if (Object.keys(item).some(key => !["name", "kind", "nullable"].includes(key))) {
      throw new Error("键、时间、币种和版本候选的值合同只能包含名称、类型和可空性")
    }
    return
  }
  if (use.role === "read" && Object.keys(item).some(key =>
    !["name", "kind", "nullable", "maxLength", "min", "max", "values"].includes(key))) {
    throw new Error("候选输出字段包含公开合同以外的属性")
  }
  if (kind === "enum") checkEnum(use, item.values, models)
  else if ("values" in item) throw new Error("非枚举字段不能携带枚举键")
  if (item.maxLength !== (local?.maxLength ?? field.maxLength)) throw new Error("候选与字段用途的长度上限不符")
  if (field.kind === "integer") {
    const range = integerRange(field)
    const min = local?.min ?? range.min
    const max = local?.max ?? range.max
    if (item.min !== min || item.max !== (max < Number.MAX_SAFE_INTEGER ? max : undefined)) {
      throw new Error("候选与来源字段的整数范围不符")
    }
  } else if (kind === "int64") {
    if (item.min !== "-9223372036854775808" || "max" in item) throw new Error("候选与原列的 Int64 范围不符")
  } else if ("min" in item || "max" in item) throw new Error("非整数候选字段不能携带整数范围")
}

// 条件唯一只约束部分行。这里的限量和稳定排序只能由直接读取和真实主键证明。
function checkPartialRead(entry: ReturnType<typeof operation>, models: Models) {
  const sources = new Set([entry.origin.model.id, ...entry.uses.map(use => use.field.modelId)])
  const partial = [...sources].some(id => models.get(id)?.keyGroups.some(group => group.kind === "partialUnique"))
  if (!partial) return
  const key = models.get(entry.origin.model.id)?.key
  const order = entry.uses.filter(use => use.role === "order")
  const read = entry.bounded
  if ("serviceCalls" in entry || read?.bound.kind !== "limit" || read.bound.limit < 1 ||
    read.bound.limit > 100 || read.bound.limit > (read.resultMaxItems ?? 0) ||
    sources.size !== 1 || entry.uses.some(use => use.join) ||
    !key || key.nullable || order.length !== 1 || order[0]?.field !== key || order[0].direction !== "asc") {
    throw new Error("含条件唯一的候选须直接读取单一模型并按真实主键升序限量")
  }
}

function link(entry: ReturnType<typeof operation>, approved: Record<string, unknown>, contract: Record<string, unknown>,
  models: Models, receipt: boolean) {
  const command = contract.kind === "command"
  if (entry.bounded && "group" in entry.bounded.bound) throw new Error("按唯一组合读取暂不支持候选")
  if ("aggregate" in entry && entry.aggregate?.sum.nullable) throw new Error("可空合计暂不支持客户端候选")
  if (entry.uses.some(use => use.role === "order" && use.field.nullable)) {
    throw new Error("可空排序暂不支持客户端候选")
  }
  if (entry.uses.some(use => use.join?.from.nullable)) {
    throw new Error("可空外键暂不支持客户端候选")
  }
  checkPartialRead(entry, models)
  const grouped = "grouped" in entry ? entry.grouped : undefined
  // 只接受这个根操作声明的错误。可空和非空单行查询可以有完全相同的公开路径。
  const declared = grouped?.missingError ?? entry.bounded?.onMissing?.code
  const expected = declared ? [...queryErrors, declared] : command ? commandErrors : queryErrors
  const errors = contract.errors
  if (!Array.isArray(errors) || errors.length !== expected.length || expected.some((code, i) => errors[i] !== code)) {
    throw new Error(`候选操作 ${entry.origin.name} 的错误合同与操作种类不符`)
  }
  const input = record(contract.input)
  const output = record(contract.output)
  const write = command ? commandInputs(entry, contract, approved, receipt) : undefined
  const group = grouped ? groupedSources(entry, input, output) : undefined
  const totals = entry.origin.kind === "aggregateQuery" ? aggregateSources(entry, input, output) : undefined
  const filters = new Map(entry.uses.filter(u => u.role === "filter" && u.input).map(u => [u.input!.name, u]))
  const inputSites = write?.inputs ?? group?.inputs ?? new Map<string, CandidateSource>(filters)
  const outputs = group?.outputs ?? totals?.outputs ?? new Map<string, CandidateSource>()
  function checkFields(fields: unknown, uses: Map<string, ApiUse>, prefix = "") {
    const remaining = new Map(uses)
    for (const [index, raw] of list(fields).entries()) {
      const item = record(raw)
      const path = prefix + text(item.name)
      const use = remaining.get(path)
      if (!use) throw new Error("候选字段重复或没有同版用途")
      if (use.role === "filter") {
        only(item, ["name", "kind", "nullable", "optional", "maxLength"])
        if (use.conditionIndex !== index || !use.input || item.optional !== use.input.optional) {
          throw new Error(`分页候选筛选 ${path} 的顺序或可省略性不符`)
        }
        // 直接等值、关联和文本包含已在读取分页计划时核对。
        const { kind, nullable } = use.field
        const foreign = kind === "reference" && !nullable
        if (!foreign && kind !== "boolean" && kind !== "text") {
          throw new Error(`分页候选筛选 ${path} 只支持本表非空外键、布尔和文本`)
        }
      }
      const currency = typeof item.currency === "string" ? uses.get(prefix + item.currency) : undefined
      if (use.input) {
        // 输入是否必填已按用途核对。值类型与可空性继续与投影共用同一套检查。
        const { optional, ...value } = item
        checkField(use, value, models, currency)
      } else checkField(use, item, models, currency)
      remaining.delete(path)
    }
    if (remaining.size) throw new Error("候选缺少同版用途对应的字段")
  }
  // 父行和每组预览各自解析别名。两个 name 可以同名，但不能跨层替代。
  function projection(fields: unknown, prefix: string, stage?: "parentPage" | "groupPreview") {
    const reads = new Map<string, ApiUse>()
    const currencies = new Set<string>()
    for (const use of entry.uses) {
      if (use.role !== "read" || stage && !use.stages?.includes(stage)) continue
      const path = prefix + use.output
      if (outputs.has(path) || path === group?.previewPath) throw new Error("候选输出路径重复")
      if (use.field.kind === "currency") {
        if (currencies.has(use.field.id)) throw new Error("同一币种字段不能有多个公开别名")
        currencies.add(use.field.id)
      }
      reads.set(path, use)
      outputs.set(path, use)
    }
    checkFields(fields, reads, prefix)
  }
  if (group) {
    projection(group.fields, "list.", "parentPage")
    projection(group.previewFields, group.previewPath + ".", "groupPreview")
  } else if (write) {
    for (const batch of write.branches ?? [write]) checkFields(batch.fields, batch.inputs, batch.prefix)
  } else if (entry.paging) {
    // 每次 whereExists 的外键和条件仅在 uses 中追溯，不能随公开分页合同交付。
    only(input, ["kind", "minPageIndex", "defaultPageIndex", "maxPageIndex", "minPageSize",
      "defaultPageSize", "maxPageSize", "maxOffset", "fields"])
    only(output, ["kind", "name", "maxItems", "fields", "total"])
    if (input.minPageIndex !== 1 || input.defaultPageIndex !== 1 || input.maxPageIndex !== Number.MAX_SAFE_INTEGER ||
      input.minPageSize !== 1 || input.maxOffset !== 100_000) {
      throw new Error("分页候选的页码、最小页长或偏移上限与固定合同不符")
    }
    if ("serviceCalls" in entry || input.kind !== "page" || output.kind !== "page" || output.name !== "list" ||
      input.defaultPageSize !== entry.paging.defaultPageSize || input.maxPageSize !== entry.paging.maxPageSize ||
      output.maxItems !== entry.paging.maxPageSize) {
      throw new Error("分页候选与原操作的分页合同不符")
    }
    checkFields(input.fields, filters)
    const total = record(output.total)
    only(total, ["name", "kind", "nullable", "min"])
    if (total.name !== "total" || total.kind !== "int64" || total.nullable !== false || total.min !== "0") {
      throw new Error("分页总数须为必填非负 Int64")
    }
    const page = { path: "action.page", span: entry.paging.span }
    inputSites.set("pageIndex", page)
    inputSites.set("pageSize", page)
    outputs.set("total", page)
  } else if (entry.bounded?.bound.kind === "one") {
    only(contract, ["operationId", "name", "kind", "input", "output", "errors"])
    only(input, ["kind", "name"])
    only(output, ["kind", "name", "fields"])
    const resultKind = entry.bounded.resultNullable ? "nullableObject" : "object"
    if (input.kind !== "uuid" || filters.size !== 1 || !filters.has(text(input.name)) ||
      output.kind !== resultKind || output.name !== entry.bounded.result) {
      throw new Error("主键单行候选的输入、结果名或可空性与本操作不符")
    }
  } else if (entry.bounded) {
    const { bound, result, resultMaxItems } = entry.bounded
    only(output, ["kind", "name", "maxItems", "fields"])
    if (bound.kind === "keySet") {
      only(input, ["kind", "name", "minItems", "maxItems"])
      if (input.kind !== "uuidArray" || filters.size !== 1 || !filters.has(text(input.name)) ||
        input.minItems !== bound.minItems || input.maxItems !== bound.maxItems || bound.minItems > bound.maxItems) {
        throw new Error("键集候选的输入名称或数量限制与原操作不符")
      }
    } else {
      only(input, ["kind"])
      if (bound.kind !== "limit" || input.kind !== "none") throw new Error("限量读取候选不能增加输入")
    }
    const maximum = bound.kind === "keySet" ? bound.maxItems : bound.limit
    if (maximum < 1 || maximum > 100 || maximum > (resultMaxItems ?? 0) ||
      output.kind !== "list" || output.name !== result || output.maxItems !== maximum) {
      throw new Error("有界读取候选与结果或条数上限不符")
    }
  }
  if (!group && (!command || entry.result)) projection(totals?.fields ?? output.fields, text(output.name) + ".")
  function paths(selection: unknown, uses: Map<string, CandidateSource>) {
    const names = list(selection).map(text)
    if (names.length !== uses.size || new Set(names).size !== names.length) {
      throw new Error("候选路径与显式批准的范围不符")
    }
    return names.map(path => {
      const use = uses.get(path)
      if (use) return { path, source: use.path, span: use.input?.span ?? use.span }
      throw new Error("候选的公开路径无法关联同版计划")
    })
  }
  const kind = command ? { kind: "command" as const, recovery: receipt ? "receipt" as const : null } : { kind: "query" as const }
  return {
    contract: structuredClone({ ...kind, input, output, errors: errors.map(text) }),
    input: paths(approved.input, inputSites),
    ...(write?.branches && { branches: write.branches.map(branch => ({
      name: branch.name, input: paths(branch.approved, branch.inputs),
    })) }),
    output: paths(approved.output, outputs),
  }
}

/** 只读构建侧 Lint 交付的核对记录，摘要只用于发现内容串换。 */
export function candidateIndex(plan: Record<string, unknown>, raw: unknown, applicationId: string,
  operations: ReadonlyMap<string, ReturnType<typeof operation>>, models: Models) {
  const check = record(raw)
  const candidate = record(check.candidate)
  const scope = record(check.approval)
  if (check.scope !== "candidate" || check.complete !== true || candidate.formatVersion !== 1 ||
    check.evidenceId !== digest([plan, scope, candidate])) {
    throw new Error("候选核对未完成或证据已变化")
  }
  return { ...projectCandidate(plan, scope, candidate, applicationId, operations, models, false),
    evidenceId: text(check.evidenceId) }
}

// 两种入口共用逐项来源和范围核对。只有受信宿主入口能继续核实回执依赖。
export function projectCandidate(plan: Record<string, unknown>, scope: Record<string, unknown>,
  candidate: Record<string, unknown>, applicationId: string,
  operations: ReadonlyMap<string, ReturnType<typeof operation>>, models: Models, receipts: boolean) {
  if (candidate.formatVersion !== 1) throw new Error("候选格式不符")
  const identity = {
    candidateId: text(candidate.candidateId), consumerProjectId: text(candidate.consumerProjectId),
    target: text(candidate.target), providerApplicationId: text(candidate.providerApplicationId),
  }
  if (candidate.buildId !== plan.buildId || scope.buildId !== plan.buildId ||
    identity.providerApplicationId !== applicationId || scope.providerApplicationId !== applicationId ||
    identity.consumerProjectId !== scope.consumerProjectId || identity.target !== scope.target) {
    throw new Error("候选、批准范围与计划不一致")
  }
  const approved = new Map<string, Record<string, unknown>>()
  for (const raw of list(scope.operations)) {
    const selection = record(raw)
    only(selection, ["operationId", "kind", "input", "branches", "output"])
    const id = text(selection.operationId)
    if (approved.has(id)) throw new Error("候选核对记录中的批准项重复")
    approved.set(id, selection)
  }
  const links = new Map<string, ReturnType<typeof link>>()
  for (const raw of list(candidate.operations)) {
    const contract = record(raw)
    if (receipts && contract.kind === "query") only(contract, ["operationId", "name", "kind", "input", "output", "errors"])
    const id = text(contract.operationId)
    const entry = operations.get(id)
    const selection = approved.get(id)
    if (!selection || !entry || entry.origin.name !== contract.name) throw new Error("候选无法关联获准的根操作")
    if (entry.origin.access) throw new Error("带访问例外的操作尚不支持客户端候选")
    if (entry.origin.kind === "totalQuery") throw new Error("无分组总计暂不支持客户端候选")
    if (entry.origin.kind === "collectionQuery") throw new Error("整组读取暂不支持客户端候选")
    if (entry.origin.kind === "collectionSave") throw new Error("整组保存暂不支持客户端候选")
    if (!entry.variant && "branches" in selection) throw new Error("只有互斥命令可按分支批准")
    if (["command", "delete", "variantCommand"].includes(entry.origin.kind)) {
      if (selection.kind !== "command" || contract.kind !== "command") throw new Error("根命令须有明确的写入批准")
    } else if ("kind" in selection || contract.kind !== "query" || "recovery" in contract ||
      !["boundedQuery", "query", "groupedQuery", "aggregateQuery"].includes(entry.origin.kind)) {
      throw new Error("候选无法关联获准的根查询")
    }
    links.set(id, link(entry, selection, contract, models, receipts && contract.recovery === "receipt"))
    approved.delete(id)
  }
  if (approved.size || !links.size) throw new Error("候选操作与批准清单不一致")
  // 安装件只能与生成器实际接收的整份候选绑定。历史材料不足时仍可查独立的来源位置。
  const { maxRequestBytes, maxResponseBytes } = candidate
  const limits = maxRequestBytes === 256 * 1024 && maxResponseBytes === 256 * 1024 &&
    createHash("sha256").update(JSON.stringify({ ...candidate, candidateId: "" })).digest("hex") === identity.candidateId
    ? { maxRequestBytes, maxResponseBytes } : undefined
  return { identity, links, limits }
}
