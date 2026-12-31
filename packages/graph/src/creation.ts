import { count, flag, list, location, record, text } from "./evidence.js"
import type { ApiUse, model } from "./operation.js"

type Model = ReturnType<typeof model>

function field(owner: Model, name: unknown) {
  const found = owner.fields.get(text(name))
  if (!found) throw new Error("创建计划引用了不存在的字段")
  if (found.system) throw new Error("创建不能给系统字段赋值")
  return found
}

/** 生成键、派生值、请求赋值各自保留来源。输入可选只表示允许省略，实际采用情况由语句证明。 */
export function creation(action: Record<string, unknown>, parent: Model, child: Model) {
  const sites = record(action.sites)
  const path = record(action.path)
  const link = record(action.foreignKey)
  const parentKey = parent.key
  if (!parentKey) throw new Error("创建计划缺少父项主键")
  if (typeof path.prefix !== "string") throw new Error("路径前缀缺少文本依据")
  const foreign = field(child, link.field)
  if (link.model !== child.origin.name || link.via !== null || foreign.references !== parent.origin.name) {
    throw new Error("创建计划的子项外键不属于当前父项")
  }

  const uses: ApiUse[] = []
  function insert(owner: Model, side: "parent" | "child", derived: ApiUse) {
    const plan = record(action[side])
    const key = field(owner, plan.key)
    if (key !== owner.key) throw new Error("生成键与所写模型的主键不符")
    const span = location(plan.span)
    const insert = side === "parent" ? "insertParent" : "insertChild"
    uses.push({ role: "generatedKey", insert, path: `action.${side}.key`, field: key, span }, { ...derived, insert })
    list(plan.values).forEach((raw, i) => {
      const value = record(raw)
      uses.push({
        role: "write", insert, path: `action.${side}.values[${i}]`,
        field: field(owner, value.field), span: location(value.span),
        input: { name: text(value.input), optional: flag(value.optional), span: location(value.inputSpan) },
      })
    })
    return {
      model: owner.origin, items: text(plan.items), minItems: count(plan.minItems),
      maxItems: count(plan.maxItems), span, execute: location(plan.execute),
    }
  }
  const parents = insert(parent, "parent", {
    role: "write", path: "action.path", span: location(path.span), reference: location(path.keySpan),
    field: field(parent, path.field), keySource: parentKey,
  })
  const children = insert(child, "child", {
    role: "write", path: "action.foreignKey", span: location(link.span), reference: location(sites.parentKey),
    field: foreign, keySource: parentKey, join: { from: foreign, to: parentKey },
  })
  const result = text(action.result)
  const output = location(sites.result)
  uses.push({ role: "read", path: "action.result", span: output, field: parentKey, output: result })
  return {
    uses,
    creation: {
      parent: parents, child: children, maxTotalItems: count(action.maxTotalItems),
      prefix: path.prefix, result, recovery: text(action.recovery),
      sites: {
        flatten: location(sites.flatten), parentKey: location(sites.parentKey),
        childGuard: location(sites.childGuard), result: output,
      },
    },
  }
}
