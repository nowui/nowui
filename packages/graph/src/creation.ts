import type { SourceSpan } from "@nowui/compiler"
import { ordered, rightHandSide, spanKey } from "./locations.js"
import { count, flag, list, location, record, text } from "./evidence.js"
import { requestInput } from "./constraints.js"
import { commandResult } from "./command-result.js"
import type { ApiUse, model } from "./operation.js"

type Model = ReturnType<typeof model>

function field(owner: Model, name: unknown) {
  const found = owner.fields.get(text(name))
  if (!found) throw new Error("创建计划引用了不存在的字段")
  if (found.system) throw new Error("创建不能给系统字段赋值")
  return found
}

/** 生成键、派生值、请求赋值各自保留来源。输入可选只表示允许省略，实际采用情况由语句证明。 */
export function creation(action: Record<string, unknown>, parent: Model, child: Model, execute: SourceSpan) {
  const sites = record(action.sites)
  if (sites.result !== undefined) throw new Error("创建结果只能由同一份结果合同声明")
  const path = record(action.path)
  const link = record(action.foreignKey)
  const parentKey = parent.key
  if (!parentKey) throw new Error("创建计划缺少父项主键")
  if (typeof path.prefix !== "string") throw new Error("路径前缀缺少文本依据")
  const foreign = field(child, link.field)
  if (link.model !== child.origin.name || link.via !== null || foreign.kind !== "reference" || foreign.nullable ||
    foreign.references !== parent.origin.name) {
    throw new Error("创建计划的子项外键不属于当前父项")
  }

  const target = field(parent, path.field)
  if (target.kind !== "text" || path.prefix.includes("\0") || !target.maxLength ||
    [...path.prefix].length + 36 > target.maxLength) {
    throw new Error("创建路径列须容纳前缀和完整主键")
  }
  const pathSpan = location(path.span)
  const pathKey = location(path.keySpan)
  const flatten = location(sites.flatten)
  const parentKeySite = location(sites.parentKey)
  const childGuard = location(sites.childGuard)
  const uses: ApiUse[] = []
  function insert(owner: Model, side: "parent" | "child", derived: ApiUse) {
    const plan = record(action[side])
    const key = field(owner, plan.key)
    if (key !== owner.key) throw new Error("生成键与所写模型的主键不符")
    const span = location(plan.span)
    const insert = side === "parent" ? "insertParent" : "insertChild"
    uses.push({ role: "generatedKey", insert, path: `action.${side}.key`, field: key, span },
      { ...derived, insert, permission: "write" })
    const assigned = new Set([key.id, derived.field.id])
    const inputs = new Set(side === "parent" ? [text(record(action.child).items)] : [])
    const values = list(plan.values)
    if (values.length > 32) throw new Error("创建输入赋值最多 32 列")
    const start = side === "parent" ? span : childGuard
    const end = location(plan.execute)
    if (!ordered(start, derived.span, end)) throw new Error("派生列须定位在本次创建链内")
    let previous = start
    values.forEach((raw, i) => {
      const value = record(raw)
      const column = field(owner, value.field)
      if (assigned.has(column.id)) throw new Error("同一创建列不能有多个来源")
      assigned.add(column.id)
      if (column.kind === "reference" || column.kind === "decimal" || column.kind === "currency") {
        throw new Error("创建输入不支持直接赋值外键、小数或币种")
      }
      const optional = flag(value.optional)
      if (optional && !("createDefault" in column)) throw new Error("创建的可省略列缺少默认值")
      const source = requestInput(column, value, optional)
      if (inputs.has(source.input.name)) throw new Error("创建输入不能重复使用或占用子项数组")
      inputs.add(source.input.name)
      const assignment = location(value.span)
      if (!rightHandSide(assignment, source.input.span) || !ordered(previous, assignment, end) ||
        assignment.start < derived.span.end && derived.span.start < assignment.end) {
        throw new Error("创建赋值须按顺序定位到原项，不能与派生列共用位置")
      }
      previous = assignment
      uses.push({
        role: "write", insert, path: `action.${side}.values[${i}]`,
        field: column, span: assignment, permission: "write", ...source,
      })
    })
    // 未映射到请求的列只能从模型取得默认值，直接指回该版 IR 的声明。
    for (const [index, column] of [...owner.fields.values()].entries()) {
      if (column.system || assigned.has(column.id)) continue
      if (!("createDefault" in column)) throw new Error("创建计划缺少必填列")
      uses.push({
        role: "createDefault", insert, field: column, span: column.span,
        path: `models[${owner.index}].fields[${index}].default`,
      })
    }
    return {
      model: owner.origin, items: text(plan.items), minItems: count(plan.minItems),
      maxItems: count(plan.maxItems), span, execute: end,
    }
  }
  const parents = insert(parent, "parent", {
    role: "write", path: "action.path", span: pathSpan, reference: pathKey,
    field: target, keySource: parentKey,
  })
  const children = insert(child, "child", {
    role: "write", path: "action.foreignKey", span: location(link.span), reference: parentKeySite,
    field: foreign, keySource: parentKey, join: { from: foreign, to: parentKey },
  })
  const maxTotalItems = count(action.maxTotalItems)
  if (parents.minItems < 1 || parents.minItems > parents.maxItems || parents.maxItems > 100 ||
    children.minItems > children.maxItems || children.maxItems > 100 || maxTotalItems > 100 ||
    parents.minItems * (children.minItems + 1) > maxTotalItems) {
    throw new Error("创建须有父项，父子数组及合计上限须在 100 项内且容纳最少项数")
  }
  const result = commandResult(action.result, parent, "create", parents.maxItems, uses)
  if (spanKey(execute) !== spanKey(parents.execute) || !rightHandSide(pathSpan, pathKey) ||
    !ordered(parents.span, execute, flatten, children.span, parentKeySite, childGuard, children.execute, result.returnSpan)) {
    throw new Error("创建须依次定位父项写入、展开子项、子项写入和结果返回")
  }
  return {
    uses, result,
    creation: {
      parent: parents, child: children, maxTotalItems,
      prefix: path.prefix, recovery: text(action.recovery), recoverySpan: location(action.recoverySpan),
      sites: { flatten, parentKey: parentKeySite, childGuard },
    },
  }
}
