import { count, list, location, record, text } from "./evidence.js"
import type { ApiUse, model } from "./operation.js"

type Model = ReturnType<typeof model>
const allStages = ["parentPage", "groupTotals", "groupPreview"] as const

/** 条件只声明一次，分别参与父页入选、页内汇总和预览。按实际投影保留顺序与别名。 */
export function grouped(action: Record<string, unknown>, parent: Model, child: Model) {
  const uses: ApiUse[] = []
  function direct(raw: unknown, owner: Model, path: string, role: ApiUse["role"],
    stages: NonNullable<ApiUse["stages"]>) {
    const ref = record(raw)
    const field = owner.fields.get(text(ref.field))
    if (ref.model !== owner.origin.name || ref.via !== null || !field) {
      throw new Error("无法定位分组查询中的直接字段")
    }
    const span = location(ref.span)
    const use: ApiUse = { path, role, field, span, reference: span, stages }
    uses.push(use)
    return use
  }

  function project(source: Record<string, unknown>, owner: Model, path: string, stage: "parentPage" | "groupPreview") {
    list(source.projection).forEach((raw, i) => {
      const item = record(raw)
      const use = direct(item.field, owner, `${path}.projection[${i}]`, "read", [stage])
      use.span = location(item.span)
      use.output = text(item.name)
    })
    list(source.orderBy).forEach((raw, i) => {
      const item = record(raw)
      const use = direct(item.field, owner, `${path}.orderBy[${i}]`, "order", [stage])
      use.span = location(item.span)
      use.direction = text(item.direction)
    })
  }

  const key = direct(action.key, parent, "action.key", "join", ["parentPage"])
  const foreign = direct(action.foreignKey, child, "action.foreignKey", "join", allStages)
  if (key.field !== parent.key || foreign.field.references !== parent.origin.name) {
    throw new Error("分组外键与父键不一致")
  }
  foreign.join = { from: foreign.field, to: key.field }
  project(action, parent, "action", "parentPage")
  list(action.conditions).forEach((raw, i) => {
    const item = record(raw)
    const use = direct(item.field, child, `action.conditions[${i}]`, "filter", allStages)
    use.span = location(item.span)
    use.operator = text(item.comparison)
    const value = item.value
    if (typeof value !== "boolean" && !(typeof value === "number" && Number.isSafeInteger(value))) {
      throw new Error("条件常量不能精确表示")
    }
    use.value = value
  })

  const aggregate = record(action.aggregate)
  const preview = record(action.preview)
  const groupKey = direct(aggregate.key, child, "action.aggregate.key", "aggregate", ["groupTotals"])
  const sum = direct(aggregate.sum, child, "action.aggregate.sum", "aggregate", ["groupTotals"])
  sum.output = text(aggregate.sumName)
  const previewKey = direct(preview.key, child, "action.preview.key", "join", ["groupPreview"])
  if (groupKey.field !== foreign.field || previewKey.field !== foreign.field) {
    throw new Error("汇总和预览未使用同一个分组键")
  }
  project(preview, child, "action.preview", "groupPreview")

  const sites = record(action.sites)
  const grouped = {
    child: child.origin, missingError: text(action.missingError),
    aggregate: { countName: text(aggregate.countName), sumName: sum.output, span: location(aggregate.span) },
    preview: {
      limit: count(preview.limit), itemsName: text(preview.itemsName),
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
