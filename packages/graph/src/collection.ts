import type { SourceSpan } from "@nowui/compiler"
import { missingResult } from "./error-codes.js"
import { count, location, publicName, record } from "./evidence.js"
import { directField } from "./grouped.js"
import { addDistinctSpan, inside } from "./keys.js"
import { ordered, spanKey } from "./locations.js"
import type { ApiUse, FieldOrigin, OperationOrigin, model } from "./operation.js"

type Model = ReturnType<typeof model>

function fields(raw: unknown, names: string[]) {
  const data = record(raw)
  if (Object.keys(data).some(name => !names.includes(name))) throw new Error("整组读取包含未支持的设置")
  return data
}

function name(value: unknown) {
  if (value === "__proto__") throw new Error("整组读取不能使用保留名称")
  return publicName(value)
}

function projection(raw: unknown, owner: Model, path: string, resultName: string, role: "read" | "collectionVersion") {
  const value = fields(raw, ["name", "field", "span"])
  const use = directField(value.field, owner, path, role)
  const span = location(value.span)
  const reference = inside(use.span, span)
  // 直接投影以原列结束，集合版本的参数后仍有调用右括号。不同响应类的定义可以换序。
  const validEnd = role === "collectionVersion" ? reference.end < span.end : reference.end === span.end
  if (reference.start === span.start || !validEnd) throw new Error("整组读取的原列位置与响应属性的写法不符")
  if (role === "read") use.permission = role
  return { ...use, output: name(value.name), resultName, span, reference }
}

function match(raw: unknown, field: FieldOrigin, path: string) {
  const term = fields(raw, ["fieldId", "input", "span", "fieldSpan", "inputSpan", "sourceSpan"])
  const span = location(term.span)
  const reference = inside(term.fieldSpan, span)
  const input = {
    name: name(term.input), optional: false, span: inside(term.inputSpan, span), sourceSpan: location(term.sourceSpan),
  }
  if (field.id !== term.fieldId || reference.start !== span.start ||
    input.span.end !== span.end || reference.end >= input.span.start) {
    throw new Error("整组读取的等值条件与原列、输入位置不符")
  }
  return { role: "filter", permission: "filter", operator: "equal", path, field, span, reference, input } as const
}

/** 父键划定范围。集合版本指向范围外键，不能用父行版本或同表另一侧外键代替。 */
export function collectionQuery(action: Record<string, unknown>, origin: OperationOrigin, parent: Model, child: Model) {
  fields(action, ["kind", "scope", "scopeSpan", "key", "version", "parent", "one", "onMissing", "items", "itemsSpan",
    "itemsBindingSpan", "resultSpan", "member", "filter", "orderBy", "groupSpan", "maxItems"])
  const scope = name(action.scope)
  const items = name(action.items)
  const maxItems = count(action.maxItems)
  const key = projection(action.key, parent, "action.key", scope, "read")
  const version = projection(action.version, child, "action.version", scope, "collectionVersion")
  const member = projection(action.member, child, "action.member", items, "read")
  if (scope === items || key.output === version.output || maxItems < 1 || maxItems > 100) {
    throw new Error("整组读取的同级名称不能重复，成员上限须为 1 至 100")
  }
  if (parent === child || parent.origin.moduleId !== origin.moduleId || child.origin.moduleId !== origin.moduleId ||
    key.field !== parent.key || key.field.nullable || member.field === version.field ||
    [version.field, member.field].some(field => field.kind !== "reference" || field.nullable ||
      field.targetKey?.modelId !== parent.origin.id || field.targetKey.fieldId !== key.field.id)) {
    throw new Error("整组读取的范围和成员须由同一模型的两个不同非空外键指向同一父主键")
  }
  const group = child.keyGroups.find(g => g.kind === "unique" && g.fields.length === 2 &&
    g.fields[0]!.field === version.field && g.fields[1]!.field === member.field)
  if (!group || spanKey(group.span) !== spanKey(location(action.groupSpan)) || !ordered(child.origin.span, group.span)) {
    throw new Error("整组读取须按范围外键、成员列的顺序匹配无条件唯一组")
  }
  const left = inside(group.fields[0]!.span, group.span)
  const right = inside(group.fields[1]!.span, group.span)
  if (left.end >= right.start) throw new Error("范围与成员须按唯一组的声明顺序定位")
  const lookup = match(action.parent, key.field, "action.parent")
  const filter = match(action.filter, version.field, "action.filter")
  if (lookup.input.name !== filter.input.name || spanKey(lookup.input.sourceSpan) !== spanKey(filter.input.sourceSpan)) {
    throw new Error("父行与成员须使用同一必填输入")
  }
  const term = fields(action.orderBy, ["field", "direction", "span"])
  const sort = directField(term.field, child, "action.orderBy", "order")
  if (sort.field !== member.field || term.direction !== "asc") throw new Error("整组读取须按成员原列升序排列")
  const order: ApiUse = { ...sort, permission: "order", direction: "asc", span: location(term.span) }

  const one = location(action.one)
  const onMissing = missingResult(action.onMissing)
  const itemsBindingSpan = location(action.itemsBindingSpan)
  const scopeSpan = location(action.scopeSpan)
  const resultSpan = location(action.resultSpan)
  const itemsSpan = location(action.itemsSpan)
  if (!ordered(origin.span, onMissing.declarationSpan, onMissing.bindingSpan, lookup.span, one, onMissing.testSpan,
    onMissing.failSpan, itemsBindingSpan, filter.span, order.span, sort.span, origin.execute, scopeSpan, resultSpan)) {
    throw new Error("整组读取须按父行、判空、成员查询和返回的顺序定位")
  }
  const declarations: SourceSpan[] = []
  for (const site of [lookup.input.sourceSpan, key.span, version.span, member.span, onMissing.responseSpan, itemsSpan, group.span]) {
    if (!ordered(site) || site.file === origin.span.file && site.end > origin.span.start) {
      throw new Error("整组读取的同文件声明须先于本次操作")
    }
    addDistinctSpan(declarations, site)
  }
  const relation = {
    moduleId: child.origin.moduleId, modelId: child.origin.id, foreignKeyId: version.field.id,
    parentModelId: parent.origin.id, parentKeyId: key.field.id,
  }
  // 同一授权须允许指定父键下的完整成员范围。写入资格不产生写点，成员白名单不能证明完整。
  const { modelId, foreignKeyId, parentModelId, parentKeyId } = relation
  const requirements = {
    operationId: origin.id, sameGrant: true, rows: [parentModelId],
    collection: { foreignKeyId, parentInput: lookup.input.name, memberRowWhitelistAllowed: false },
    read: [parentKeyId, member.field.id], filter: [parentKeyId, foreignKeyId],
    join: [parentKeyId, foreignKeyId], order: [member.field.id],
    create: [modelId], delete: [modelId], write: [foreignKeyId, member.field.id],
  }
  const collection = {
    relation, group, requirements, scope, scopeSpan, one, onMissing, items, itemsSpan, itemsBindingSpan, resultSpan, maxItems,
  }
  const uses: ApiUse[] = [key, version, lookup, member, filter, order]
  return { collection, uses }
}
