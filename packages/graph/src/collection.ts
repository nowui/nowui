import type { SourceSpan } from "@nowui/compiler"
import { missingResult } from "./error-codes.js"
import { count, location, publicName, record } from "./evidence.js"
import { directField } from "./grouped.js"
import { addDistinctSpan, inside } from "./keys.js"
import { ordered, spanKey } from "./locations.js"
import type { ApiUse, FieldOrigin, OperationOrigin, model, operation } from "./operation.js"

type Model = ReturnType<typeof model>

export function fields(raw: unknown, names: string[]) {
  const data = record(raw)
  if (Object.keys(data).some(name => !names.includes(name))) throw new Error("整组操作包含未支持的设置")
  return data
}

export function name(value: unknown) {
  if (value === "__proto__") throw new Error("整组操作不能使用保留名称")
  return publicName(value)
}

export function projection(raw: unknown, owner: Model, path: string, role: "read" | "collectionVersion" = "read") {
  const value = fields(raw, ["name", "field", "span"])
  const use = directField(value.field, owner, path, role)
  const span = location(value.span)
  const reference = inside(use.span, span)
  // 直接投影以原列结束，集合版本的参数后仍有调用右括号。不同响应类的定义可以换序。
  const validEnd = role === "collectionVersion" ? reference.end < span.end : reference.end === span.end
  if (reference.start === span.start || !validEnd) throw new Error("整组读取的原列位置与响应属性的写法不符")
  if (role === "read") use.permission = role
  return { ...use, name: name(value.name), span, reference }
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
export function collectionSource(action: Record<string, unknown>, origin: OperationOrigin, parent: Model, child: Model) {
  const maxItems = count(action.maxItems)
  const key = projection(action.key, parent, "action.key")
  const version = projection(action.version, child, "action.version", "collectionVersion")
  const member = projection(action.member, child, "action.member")
  if (!ordered(key.span, version.span)) throw new Error("整组范围声明须依次提供父主键和集合版本")
  if (key.name === version.name || maxItems < 1 || maxItems > 100) {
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
  const order = { ...sort, permission: "order" as const, direction: "asc", span: location(term.span), reference: sort.span }

  const one = location(action.one)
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
  return { key, version, member, lookup, filter, order, one, relation, group, requirements, maxItems }
}

export function checkDeclarations(origin: OperationOrigin, sites: SourceSpan[]) {
  const declarations: SourceSpan[] = []
  for (const site of sites) {
    if (!ordered(site) || site.file === origin.span.file && site.end > origin.span.start) {
      throw new Error("整组操作的同文件声明须先于本次操作")
    }
    addDistinctSpan(declarations, site)
  }
}

/** 只有同时装配同一角色的读写时才比较容量，不能用截断读取提交整组。 */
export function checkCollectionCapacities(entries: Iterable<ReturnType<typeof operation>>) {
  const scopes = new Map<string, { read: boolean; save: boolean; limits: Set<number> }>()
  for (const entry of entries) {
    const source = "collection" in entry ? entry.collection : "save" in entry ? entry.save : undefined
    if (!source) continue
    const { moduleId, parentKeyId, foreignKeyId } = source.relation
    const key = [moduleId, parentKeyId, foreignKeyId].join("/")
    const scope = scopes.get(key) ?? { read: false, save: false, limits: new Set<number>() }
    scope.read ||= "collection" in entry
    scope.save ||= "save" in entry
    scope.limits.add(source.maxItems)
    if (scope.read && scope.save && scope.limits.size > 1) throw new Error("同一集合的整组读取与保存容量不一致")
    scopes.set(key, scope)
  }
}

export function collectionQuery(action: Record<string, unknown>, origin: OperationOrigin, parent: Model, child: Model) {
  fields(action, ["kind", "scope", "scopeSpan", "key", "version", "parent", "one", "onMissing", "items", "itemsSpan",
    "itemsBindingSpan", "resultSpan", "member", "filter", "orderBy", "groupSpan", "maxItems"])
  const scope = name(action.scope)
  const items = name(action.items)
  if (scope === items) throw new Error("整组读取的范围和成员名称不能重复")
  const { key, version, member, lookup, filter, order, one, relation, group, requirements, maxItems } =
    collectionSource(action, origin, parent, child)
  const onMissing = missingResult(action.onMissing)
  const itemsBindingSpan = location(action.itemsBindingSpan)
  const scopeSpan = location(action.scopeSpan)
  const resultSpan = location(action.resultSpan)
  const itemsSpan = location(action.itemsSpan)
  if (!ordered(origin.span, onMissing.declarationSpan, onMissing.bindingSpan, lookup.span, one, onMissing.testSpan,
    onMissing.failSpan, itemsBindingSpan, filter.span, order.span, order.reference, origin.execute, scopeSpan, resultSpan)) {
    throw new Error("整组读取须按父行、判空、成员查询和返回的顺序定位")
  }
  checkDeclarations(origin, [lookup.input.sourceSpan, key.span, version.span, member.span, onMissing.responseSpan,
    itemsSpan, group.span])
  const collection = {
    relation, group, requirements, scope, scopeSpan, one, onMissing, items, itemsSpan, itemsBindingSpan, resultSpan, maxItems,
  }
  function output({ name, ...use }: typeof key, resultName: string): ApiUse {
    return { ...use, output: name, resultName }
  }
  const uses: ApiUse[] = [output(key, scope), output(version, scope), lookup, output(member, items), filter, order]
  return { collection, uses }
}
