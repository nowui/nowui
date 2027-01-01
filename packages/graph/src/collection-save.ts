import { checkDeclarations, collectionSource, fields, name, projection } from "./collection.js"
import { declaredError } from "./error-codes.js"
import { location, permanentId, text } from "./evidence.js"
import { directField } from "./grouped.js"
import { inside } from "./keys.js"
import { ordered } from "./locations.js"
import type { ApiUse, FieldOrigin, model, OperationOrigin } from "./operation.js"

type Model = ReturnType<typeof model>
type Source = ReturnType<typeof collectionSource>

function input(raw: unknown) {
  const value = fields(raw, ["name", "span"])
  return { name: name(value.name), span: location(value.span) }
}

function failure(raw: unknown) {
  const value = fields(raw, ["code", "declarationSpan", "testSpan", "failSpan"])
  return {
    code: declaredError(value.code), declarationSpan: location(value.declarationSpan),
    testSpan: location(value.testSpan), failSpan: location(value.failSpan),
  }
}

// 锁的候选键来自单个父键。保护哪侧成员须按集合版本的原外键核实。
function collectionLock(raw: unknown, parent: Model, source: Source) {
  const lock = fields(raw, ["id", "name", "slot", "mode", "keyName", "key",
    "declarationSpan", "callSpan", "inputSpan", "lockedSpan"])
  const id = text(lock.id)
  const { field, span } = directField(lock.key, parent, "action.lock.key", "key")
  const declarationSpan = location(lock.declarationSpan)
  const callSpan = location(lock.callSpan)
  const inputSpan = inside(lock.inputSpan, callSpan)
  if (!permanentId.test(id) || lock.mode !== "exclusive" || field !== source.key.field ||
    !ordered(declarationSpan, span) || inputSpan.start <= callSpan.start || inputSpan.end >= callSpan.end) {
    throw new Error("整组保存须用本次父键声明排他锁，并在调用内传入原父键")
  }
  return {
    status: "declared" as const, moduleId: source.relation.moduleId, id, name: name(lock.name),
    mode: "exclusive" as const, slot: name(lock.slot), keyName: name(lock.keyName), key: { field, span },
    foreignKey: { field: source.version.field, span: source.version.reference }, memberFieldId: source.member.field.id,
    input: { ...source.lookup.input, span: inputSpan }, declarationSpan, callSpan, lockedSpan: location(lock.lockedSpan),
  }
}

function assignment(raw: unknown, field: FieldOrigin, expected: string) {
  const value = fields(raw, ["field", "input", "inputSpan", "span"])
  const span = location(value.span)
  const inputSpan = inside(value.inputSpan, span)
  if (value.field !== field.name || value.input !== expected ||
    inputSpan.start <= span.start || inputSpan.end !== span.end) {
    throw new Error("整组保存的键、版本或新增列与原输入不符")
  }
  return { field, span, inputSpan }
}

function local({ name, ...use }: ReturnType<typeof projection>): ApiUse {
  return { ...use, localName: name }
}

/** 只登记差集可能经过的写点。锁、完整范围、版本比较和提交仍须逐次核实。 */
export function collectionSave(action: Record<string, unknown>, origin: OperationOrigin, parent: Model, child: Model) {
  fields(action, ["kind", "versionInput", "items", "clear", "target", "maxItems", "lock", "wanted", "invalid",
    "key", "version", "parent", "one", "stale", "currentKey", "currentVersion", "member", "filter", "orderBy",
    "groupSpan", "list", "existing", "remove", "add", "unchanged", "delete", "insert"])
  const source = collectionSource(action, origin, parent, child)
  const { key, version, lookup, one, member, filter, order, group, relation, maxItems } = source
  const versionInput = input(action.versionInput)
  const items = input(action.items)
  const clear = input(action.clear)
  const target = projection(action.target, child, "action.target")
  const currentKey = projection(action.currentKey, child, "action.currentKey")
  const currentVersion = projection(action.currentVersion, child, "action.currentVersion")
  if (!ordered(currentKey.span, currentVersion.span, member.span)) {
    throw new Error("整组保存的原组声明须依次提供主键、行版本和成员")
  }
  if (new Set([lookup.input.name, versionInput.name, items.name, clear.name]).size !== 4 ||
    new Set([currentKey.name, currentVersion.name, member.name]).size !== 3 ||
    target.field !== member.field || currentKey.field !== child.key || currentKey.field.nullable ||
    currentVersion.field.kind !== "version" || currentVersion.field.nullable) {
    throw new Error("整组保存须区分请求字段，原组须提供真实主键、行版本和目标成员列")
  }
  for (const field of child.fields.values()) {
    if (!field.system && field !== child.key && field !== member.field && field !== version.field) {
      throw new Error("整组保存只支持主键和两个外键组成的关系模型")
    }
  }

  const lock = collectionLock(action.lock, parent, source)
  const invalid = failure(action.invalid)
  const stale = failure(action.stale)
  const unchanged = failure(action.unchanged)
  if (new Set([invalid.code, stale.code, unchanged.code]).size !== 3) {
    throw new Error("整组保存的输入无效、版本过期和无变化须分别声明错误")
  }
  const wanted = location(action.wanted)
  const list = location(action.list)
  const existing = location(action.existing)
  const remove = location(action.remove)
  const add = location(action.add)
  const del = fields(action.delete, ["testSpan", "span", "key", "version", "execute"])
  const ins = fields(action.insert, ["testSpan", "span", "source", "target"])
  const deletion = { testSpan: location(del.testSpan), span: location(del.span), execute: location(del.execute) }
  const insertion = { testSpan: location(ins.testSpan), span: location(ins.span), execute: origin.execute }
  const oldKey = assignment(del.key, currentKey.field, currentKey.name)
  const oldVersion = assignment(del.version, currentVersion.field, currentVersion.name)
  const from = assignment(ins.source, version.field, lookup.input.name)
  const to = assignment(ins.target, member.field, target.name)
  checkDeclarations(origin, [lookup.input.sourceSpan, versionInput.span, items.span, clear.span, target.span,
    key.span, version.span, currentKey.span, currentVersion.span, member.span, group.span,
    lock.declarationSpan, lock.key.span])
  if (!ordered(origin.span, invalid.declarationSpan, stale.declarationSpan, unchanged.declarationSpan,
    lock.callSpan, lock.lockedSpan, wanted, invalid.testSpan, invalid.failSpan, lookup.span, one,
    stale.testSpan, stale.failSpan, filter.span, order.span, order.reference, list, existing, remove, add,
    unchanged.testSpan, unchanged.failSpan, deletion.testSpan, deletion.span, oldKey.span, oldVersion.span,
    deletion.execute, insertion.testSpan, insertion.span, from.span, to.span, insertion.execute)) {
    throw new Error("整组保存的锁、判定、原组读取与两处差集写入须指向同一操作的原始位置")
  }

  const uses: ApiUse[] = [
    local(key), local(version), lookup, local(currentKey), local(currentVersion), local(member), filter, order,
    { role: "key", path: "action.delete.key", field: oldKey.field, span: oldKey.span, permission: "filter",
      localSource: { path: currentKey.path, span: oldKey.inputSpan } },
    { role: "version", path: "action.delete.version", field: oldVersion.field, span: oldVersion.span, permission: "filter",
      localSource: { path: currentVersion.path, span: oldVersion.inputSpan } },
    { role: "write", path: "action.insert.source", field: from.field, span: from.span, permission: "write",
      input: { ...lookup.input, span: from.inputSpan } },
    { role: "write", path: "action.insert.target", field: to.field, span: to.span, permission: "write",
      input: { name: target.name, items: items.name, optional: false, span: to.inputSpan, sourceSpan: target.reference } },
  ]
  const save = {
    relation, group, maxItems, versionInput, items, clear, target: { name: target.name, span: target.span },
    wanted, invalid, one, stale, list, existing, remove, add, unchanged, delete: deletion, insert: insertion,
    requirements: {
      ...source.requirements,
      read: [...source.requirements.read, currentKey.field.id, currentVersion.field.id],
      filter: [...source.requirements.filter, currentKey.field.id, currentVersion.field.id],
      // 已存在且继续保留的成员不构成新增目标，不能额外推定对方行权限。
      onInsert: { rows: [relation.parentModelId], join: [member.field.id], target: target.name },
    },
  }
  return { save, lock, uses }
}

// 原组的主键与行版本只给删除守卫。新增目标只取自请求，不能把两个集合的下标相互替代。
export function saveConsumers(save: ReturnType<typeof collectionSave>["save"], use: ApiUse) {
  switch (use.path) {
    case "action.key":
    case "action.parent": return [save.one, save.stale.testSpan]
    case "action.version": return [save.one, save.versionInput.span, save.stale.testSpan]
    case "action.currentKey":
    case "action.currentVersion": return [save.list, save.remove, save.delete.execute]
    case "action.member": return [save.list, save.existing, save.remove, save.add]
    case "action.filter":
    case "action.orderBy": return [save.list]
    case "action.delete.key":
    case "action.delete.version": return [use.localSource?.span, save.remove, save.delete.span, save.delete.execute]
    case "action.insert.source": return [save.insert.span, save.insert.execute]
    case "action.insert.target": return [save.target.span, save.items.span, save.wanted, save.add, save.insert.span, save.insert.execute]
    default: return []
  }
}
