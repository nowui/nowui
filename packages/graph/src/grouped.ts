import type { SourceSpan } from "@nowui/compiler"
import { count, list, location, publicName, record, text } from "./evidence.js"
import { integerRange } from "./constraints.js"
import { declaredError } from "./error-codes.js"
import { checkOrder } from "./order.js"
import type { ApiUse, model } from "./operation.js"

type Model = ReturnType<typeof model>
const allStages = ["parentPage", "groupTotals", "groupPreview"] as const
const int64 = { kind: "int64", encoding: "decimal-string" } as const

export function directField(raw: unknown, owner: Model, path: string, role: ApiUse["role"]): ApiUse {
  const ref = record(raw)
  const field = owner.fields.get(text(ref.field))
  if (ref.model !== owner.origin.name || ref.via !== null || !field ||
    Object.keys(ref).some(k => !["model", "field", "via", "span"].includes(k))) {
    throw new Error("无法定位当前模型中的直接字段")
  }
  const span = location(ref.span)
  return { path, role, field, span, reference: span }
}

export function constantCondition(raw: unknown, owner: Model, path: string) {
  const item = record(raw)
  if (Object.keys(item).some(k => !["field", "span", "comparison", "value"].includes(k))) {
    throw new Error("常量筛选不能携带输入别名或其他条件")
  }
  const use = directField(item.field, owner, path, "filter")
  use.span = location(item.span)
  use.operator = text(item.comparison)
  const value = item.value
  const supported = use.field.kind === "boolean" && typeof value === "boolean" && use.operator === "equal" ||
    use.field.kind === "integer" && typeof value === "number" && Number.isSafeInteger(value) &&
    (use.operator === "equal" || use.operator === "greaterThan")
  if (use.field.nullable || !supported) {
    throw new Error("条件只支持非空布尔值相等、整数相等和整数大于比较")
  }
  use.value = value
  return use
}

function predicates(source: Record<string, unknown>, owner: Model, path: string) {
  const terms = list(source.conditions)
  if (!terms.length || terms.length > 64) throw new Error("筛选函数需要 1 至 64 项条件")
  // 同一函数可跨文件调用，也可由两组 exists 分别调用。只在本次函数体内比较位置。
  let previous: SourceSpan | undefined
  return terms.map((raw, i) => {
    const use = constantCondition(raw, owner, `${path}.conditions[${i}]`)
    const { span, reference: column } = use
    const bare = use.operator === "equal" && use.value === true
    if (!column || column.file !== span.file || column.start !== span.start || column.start >= column.end ||
      column.end > span.end || !bare && column.end === span.end ||
      previous && (previous.file !== span.file || previous.end > span.start)) {
      throw new Error("同一筛选函数的条件须按源码顺序定位，原列须位于每项开头且不能借用其他条件")
    }
    previous = span
    return use
  })
}

/** 普通分页的每次存在判断和分组读取都要求同一条可见子项满足一组条件。 */
export function childScope(source: Record<string, unknown>, parent: Model, child: Model, path: string) {
  const foreign = directField(source.foreignKey, child, path + ".foreignKey", "join")
  if (!parent.key || foreign.field.references !== parent.origin.name || foreign.field.kind !== "reference" ||
    foreign.field.nullable) throw new Error("子项外键与父键不一致")
  foreign.join = { from: foreign.field, to: parent.key }
  return { foreign, conditions: predicates(source, child, path) }
}

// 每次极值运算都占一个投影位置。即使原列相同，min 和 max 也不能合成一次用途。
function extremumUses(raw: unknown, owner: Model, fixed: { name: string; span: SourceSpan }[]) {
  const items = raw === undefined ? [] : list(raw)
  const names = new Set(fixed.map(item => item.name))
  if (names.size !== fixed.length || items.length + fixed.length > 32) {
    throw new Error("分组投影最多 32 项，且名称不能重复")
  }
  let end = 0
  return items.map((value, index) => {
    const item = record(value)
    const kind = item.kind
    if ((kind !== "min" && kind !== "max") || Object.keys(item).some(k => !["kind", "name", "field", "span"].includes(k))) {
      throw new Error("极值只支持指定原列的 min 或 max")
    }
    const output = publicName(item.name)
    if (names.has(output)) throw new Error("极值名称不能与其他投影重复")
    names.add(output)
    const source = directField(item.field, owner, `action.extrema[${index}]`, "aggregate")
    if (source.field.kind !== "integer") throw new Error("极值需要本模型的普通整数列")
    const span = location(item.span)
    const reference = source.span
    if (span.file !== reference.file || span.start >= reference.start || reference.start >= reference.end ||
      reference.end >= span.end || span.start < end ||
      fixed.some(f => f.span.file !== span.file || f.span.start < span.end && span.start < f.span.end)) {
      throw new Error("极值须按声明顺序指向各自的响应属性和原列位置")
    }
    end = span.end
    return { ...source, span, reference, operator: kind, output } as const
  })
}

/** 全局限量只读取贡献行模型。用外键自身分组，不访问它所指的模型。 */
export function aggregateQuery(action: Record<string, unknown>, owner: Model) {
  const projection = record(action.aggregate)
  const key = directField(projection.key, owner, "action.aggregate.key", "aggregate")
  const sum = directField(projection.sum, owner, "action.aggregate.sum", "aggregate")
  if (key.field.kind !== "reference" || key.field.nullable || sum.field.kind !== "integer") {
    throw new Error("当前合计需要同一模型的非空外键和普通整数")
  }
  sum.output = publicName(projection.sumName)
  const keyName = publicName(action.keyName)
  const read: ApiUse = {
    role: "read", path: "action.keyName", field: key.field, span: location(action.keySpan), output: keyName,
  }
  const orderBy = list(action.orderBy)
  if (orderBy.length !== 2) throw new Error("合计排序缺少稳定的排序依据")
  function order(index: number, kind: "sum" | "key", direction: "desc" | "asc"): ApiUse {
    const term = record(orderBy[index])
    if (term.kind !== kind || term.direction !== direction) throw new Error("合计降序后须按原分组键升序排列")
    const source = kind === "sum" ? sum : key
    return {
      role: "order", permission: "order", path: `action.orderBy[${index}]`, field: source.field, direction,
      ...(source.field.nullable && { nulls: "last" }),
      span: location(term.span), reference: source.span, orderSource: source.path,
    }
  }
  const limit = count(action.limit)
  const resultMaxItems = count(action.resultMaxItems)
  if (!limit || limit > resultMaxItems || resultMaxItems > 100) throw new Error("合计限量与列表容量不符")
  // 计数覆盖本组所有入选行。即使合计列全空，组内仍有行，只有合计会为空。
  const keyOutput = { fieldId: key.field.id, name: keyName, span: read.span }
  const countOutput = { ...int64, nullable: false, name: publicName(projection.countName), span: location(action.countSpan) }
  const sumOutput = { ...int64, nullable: sum.field.nullable, fieldId: sum.field.id, name: sum.output, span: sum.span }
  const extrema = extremumUses(action.extrema, owner, [keyOutput, countOutput, sumOutput])
  const aggregate = {
    rowModelId: owner.origin.id, whereSpan: location(action.whereSpan), groupSpan: location(projection.span),
    key: keyOutput, count: countOutput, sum: sumOutput,
    ...(extrema.length && { extrema: extrema.map(({ operator, output, field, span, reference }) => ({
      kind: operator, name: output, fieldId: field.id, span, reference,
      valueKind: "integer" as const, nullable: field.nullable, ...integerRange(field),
    })) }),
    limit, limitSpan: location(action.limitSpan), resultMaxItems,
    result: text(action.result), resultSpan: location(action.resultSpan),
  }
  const uses: ApiUse[] = [...predicates(action, owner, "action"), key, sum, ...extrema, read,
    order(0, "sum", "desc"), order(1, "key", "asc")]
  return { aggregate, uses }
}

function overlaps(a: SourceSpan, b: SourceSpan) {
  return a.file === b.file && a.start < b.end && b.start < a.end
}

/** 无分组时，即使没有贡献行也返回一行。计数来自整个筛选结果，只有合计引用具体列。 */
export function totalQuery(action: Record<string, unknown>, owner: Model, declaration: SourceSpan, execute: SourceSpan) {
  const fields = ["kind", "model", "conditions", "whereSpan", "countName", "countSpan",
    "sumName", "sum", "sumSpan", "result", "resultSpan", "resultMinItems", "resultMaxItems"]
  if (Object.keys(action).some(name => !fields.includes(name)) ||
    action.resultMinItems !== 1 || action.resultMaxItems !== 1) {
    throw new Error("无分组总计只允许直接筛选并返回一行计数与合计")
  }
  const countName = publicName(action.countName)
  const sumName = publicName(action.sumName)
  if (countName === sumName) throw new Error("总计的计数与合计须使用不同名称")
  const sum = directField(action.sum, owner, "action.sum", "aggregate")
  if (sum.field.kind !== "integer" || sum.field.nullable) throw new Error("总计只支持本模型的非空普通整数列")
  const reference = sum.span
  sum.span = location(action.sumSpan)
  sum.output = sumName
  const countSpan = location(action.countSpan)
  const whereSpan = location(action.whereSpan)
  const resultSpan = location(action.resultSpan)
  if (whereSpan.file !== declaration.file || execute.file !== declaration.file || resultSpan.file !== declaration.file ||
    declaration.end > whereSpan.start || whereSpan.end > execute.start || execute.end > resultSpan.start) {
    throw new Error("总计的筛选、执行和返回位置须按本次操作顺序排列")
  }
  const body = { ...declaration, end: resultSpan.end }
  if (overlaps(body, countSpan) || overlaps(body, sum.span) || overlaps(countSpan, sum.span) ||
    countSpan.file !== sum.span.file || sum.span.file !== reference.file ||
    sum.span.start >= reference.start || reference.end >= sum.span.end) {
    throw new Error("总计的计数与合计须分别定位到响应属性，原列须位于合计内")
  }
  const filters = predicates(action, owner, "action")
  for (const use of filters) {
    if (overlaps(body, use.span) || overlaps(countSpan, use.span) || overlaps(sum.span, use.span)) {
      throw new Error("总计的条件不能与操作或计数、合计声明重叠")
    }
    use.permission = "filter"
  }
  const total = {
    rowModelId: owner.origin.id, whereSpan,
    count: { ...int64, name: countName, nullable: false, min: "0", span: countSpan },
    sum: { ...int64, name: sumName, nullable: true, fieldId: sum.field.id, span: sum.span, reference },
    result: publicName(action.result), resultSpan, resultMinItems: action.resultMinItems, resultMaxItems: action.resultMaxItems,
  }
  return { total, uses: [...filters, sum] }
}

type Summary = ReturnType<typeof aggregateQuery>["aggregate"] | ReturnType<typeof totalQuery>["total"]

export function aggregateConsumers(group: Summary, use: ApiUse) {
  const spans = [group.resultSpan]
  if (use.role === "filter") spans.push(group.whereSpan, group.count.span)
  if (!("groupSpan" in group)) {
    if (use.role === "filter") spans.push(group.sum.span)
    return spans
  }
  spans.push(group.groupSpan)
  if (use.role === "aggregate" && use.field.id === group.key.fieldId) spans.push(group.key.span, group.count.span)
  if (use.role === "order") spans.push(group.limitSpan)
  return spans
}

/** 条件只声明一次，分别参与父页入选、页内汇总和预览。按实际投影保留顺序与别名。 */
export function grouped(action: Record<string, unknown>, parent: Model, child: Model, declaration: SourceSpan) {
  const preview = record(action.preview)
  const limit = count(preview.limit)
  if (limit < 1 || limit > 100) throw new Error("每组预览上限须在 1 至 100 内")
  const uses: ApiUse[] = []
  function direct(raw: unknown, owner: Model, path: string, role: ApiUse["role"],
    stages: NonNullable<ApiUse["stages"]>) {
    const use = directField(raw, owner, path, role)
    use.stages = stages
    uses.push(use)
    return use
  }

  function project(source: Record<string, unknown>, owner: Model, path: string, stage: "parentPage" | "groupPreview") {
    list(source.projection).forEach((raw, i) => {
      const item = record(raw)
      if ("masked" in item) throw new Error("脱敏投影只支持限量根查询")
      const use = direct(item.field, owner, `${path}.projection[${i}]`, "read", [stage])
      use.span = location(item.span)
      use.output = text(item.name)
    })
    const terms = list(source.orderBy)
    if (stage === "parentPage" && terms.length !== 1) throw new Error("分组父页只按本表主键排序")
    const order = terms.map((raw, i) => {
      const item = record(raw)
      const use = direct(item.field, owner, `${path}.orderBy[${i}]`, "order", [stage])
      if (use.field.nullable) throw new Error("分组查询不支持可空排序")
      use.span = location(item.span)
      use.direction = text(item.direction)
      return use
    })
    const end = stage === "parentPage" ? record(source.page).span : source.span
    checkOrder(order, owner.key, declaration, location(end))
  }

  const key = direct(action.key, parent, "action.key", "join", ["parentPage"])
  const { foreign, conditions } = childScope(action, parent, child, "action")
  if (key.field !== parent.key) throw new Error("分组键与父键不一致")
  foreign.stages = allStages
  uses.push(foreign)
  project(action, parent, "action", "parentPage")
  for (const use of conditions) {
    use.stages = allStages
    uses.push(use)
  }

  const aggregate = record(action.aggregate)
  const groupKey = direct(aggregate.key, child, "action.aggregate.key", "aggregate", ["groupTotals"])
  const sum = direct(aggregate.sum, child, "action.aggregate.sum", "aggregate", ["groupTotals"])
  if (sum.field.kind !== "integer" || sum.field.nullable) throw new Error("组内预览的合计只支持非空普通整数")
  sum.output = text(aggregate.sumName)
  const previewKey = direct(preview.key, child, "action.preview.key", "join", ["groupPreview"])
  if (groupKey.field !== foreign.field || previewKey.field !== foreign.field) {
    throw new Error("汇总和预览未使用同一个分组键")
  }
  project(preview, child, "action.preview", "groupPreview")

  const sites = record(action.sites)
  const grouped = {
    child: child.origin, missingError: declaredError(action.missingError),
    aggregate: { countName: text(aggregate.countName), sumName: sum.output, span: location(aggregate.span) },
    preview: {
      limit, itemsName: text(preview.itemsName),
      hasMoreName: text(preview.hasMoreName), span: location(preview.span),
    },
    sites: {
      exists: location(sites.exists), collectKeys: location(sites.collectKeys), inPage: location(sites.inPage),
      aggregateWhere: location(sites.aggregateWhere), previewWhere: location(sites.previewWhere),
      index: location(sites.index), lookupTotal: location(sites.lookupTotal), lookupPreview: location(sites.lookupPreview),
      fail: location(sites.fail), result: location(sites.result),
    },
  }
  return { grouped, uses }
}

/** 将每个字段使用点连回真正消费它的步骤。条件还可从两处 where 与共同的页内范围反查。 */
export function consumers(group: ReturnType<typeof grouped>["grouped"], use: ApiUse) {
  const { sites } = group
  const spans = [sites.result]
  if (use.stages?.includes("groupTotals")) spans.push(group.aggregate.span, sites.lookupTotal)
  if (use.stages?.includes("groupPreview")) spans.push(group.preview.span, sites.lookupPreview)
  if (use.role === "filter" || use.join) {
    spans.push(sites.exists, sites.inPage, sites.aggregateWhere, sites.previewWhere)
  }
  return spans
}
