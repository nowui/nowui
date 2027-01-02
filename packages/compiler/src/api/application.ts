import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import type { ApiPageSite, SourceSpan } from "../facts.js"
import type { projectFiles } from "../symbols.js"
import { Bindings, type Declaration } from "./bindings.js"
import { protectedUse, withoutDetails } from "./diagnostic-context.js"
import { readClass, readLink } from "./declarations.js"
import { readLock } from "./locks.js"
import { readOperation } from "./operations.js"
import { ApiError, check, location } from "./source.js"
import { call, identity, literal, object, Reader } from "./syntax.js"

function members(node: ts.Node) {
  check(ts.isArrayLiteralExpression(node), node, "请直接列出操作或操作集合，不使用中间数组")
  return node.elements.map(item => {
    check(ts.isIdentifier(item), item, "请直接引用具名声明")
    return item
  })
}

function selection(reader: Reader, entry: ts.ExportAssignment) {
  const args = reader.sdkCall(entry.expression, "application", 1)
  const operations = object(args[0]!, ["operations"]).get("operations")
  check(operations, entry, "应用必须显式选择 operations")
  const selected = new Map<string, ts.Identifier>()
  for (const item of members(operations.value)) {
    const key = reader.bindings.symbol(item)
    const first = selected.get(key)
    if (first) {
      const declaration = reader.bindings.declaration(item)
      check(declaration, item, "无法确认操作集合的原声明")
      throw new ApiError(location(item), "同一集合只能选用一次", "移除重复选用，别名仍指向原集合。", [
        { code: "NUI1001", severity: "message", span: location(declaration),
          message: "操作集合在此声明", suggestion: "核对集合的实际来源。" },
        { code: "NUI1001", severity: "message", span: location(first),
          message: "应用在此首次选用该集合", suggestion: "保留一次选用。" },
      ])
    }
    selected.set(key, item)
  }
  return selected
}

export type SelectedPages = { order: number, site: ApiPageSite }[]

async function moduleInput(bindings: Bindings, declarations: Declaration[], selected: Map<string, ts.Identifier>,
  pages?: SelectedPages) {
  const reader = new Reader(bindings, !!pages)
  const classes = []
  const locks = []
  const sets = []
  const actions = []
  for (const statement of declarations) {
    check(!statement.modifiers?.some(item => item.kind !== ts.SyntaxKind.ExportKeyword), statement,
      "声明不支持装饰器、默认导出或其他修饰符")
    if (ts.isClassDeclaration(statement)) {
      classes.push(statement)
      continue
    }
    if (ts.isFunctionDeclaration(statement)) continue
    const variable = statement.declarationList.declarations[0]!
    check(variable.initializer && !variable.type && ts.isIdentifier(variable.name), variable, "需要直接声明具名常量")
    const name = variable.name.text
    if (ts.isNumericLiteral(variable.initializer)) {
      const value = literal(variable.initializer)
      check(typeof value === "number", variable, "需要整数常量")
      reader.constants.set(name, value)
      continue
    }
    const invocation = call(variable.initializer)
    switch (bindings.sdk(invocation.expression)) {
      case "lock":
        locks.push(readLock(reader, statement, variable.name, invocation))
        break
      case "Field.via":
        readLink(reader, name, invocation)
        break
      case "api.operations":
        check(statement.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword),
          statement, "模块须具名导出集合")
        sets.push({ name: variable.name, references: members(call(invocation, 1).arguments[0]!) })
        break
      default:
        actions.push({ statement, name, invocation })
    }
  }
  const models = []
  const contracts = []
  for (const declaration of classes) {
    const result = await readClass(reader, declaration)
    if (result.kind === "model") models.push(result.model)
    else contracts.push(result.contract)
  }
  const operations = actions.map(({ statement, name, invocation }) => readOperation(reader, statement, name, invocation))
  const byName = new Map(operations.map(operation => [operation.name, operation]))
  const groups = sets.map(({ name, references }) => {
    const key = bindings.symbol(name)
    const use = selected.get(key)
    if (use) bindings.workspace.checkGroupImport(use, name)
    selected.delete(key)
    const selectedAt = use ? location(use) : null
    const members = references.map(item => {
      const operation = byName.get(bindings.local(item))
      check(operation, item, "集合只能直接引用本模块的操作")
      const kind = operation.action.kind
      if (selectedAt && pages && reader.pages && (kind === "query" || kind === "groupedQuery")) {
        // 具名请求沿本次 TS 绑定回到原类，内联请求直接使用原调用节点。
        const request = reader.pages.requests.get(operation.id)
        const named = request && ts.isIdentifier(request)
        const original = named ? bindings.declaration(request) : request
        const site = original && reader.pages.declarations.get(original)
        if (site) pages.push({ order: selectedAt.start, site: {
          operationId: operation.id, operationSpan: operation.span, executeSpan: operation.execute,
          kind: kind === "groupedQuery" ? "cursorPage" : "page",
          ...site, ...(named && { requestReferenceSpan: location(request) }),
        } })
      }
      return { id: operation.id, name: operation.name, declaration: operation.span, span: location(item) }
    })
    check(members.length, name, "操作集合不能为空")
    return {
      name: name.text, span: location(name), moduleId: bindings.workspace.owner(name).identity.id,
      selectedAt, members,
    }
  })
  return { groups, models, operations, contracts, locks }
}

export async function readApplication(project: Project, root: string, entry: string,
  sources?: { files: Awaited<ReturnType<typeof projectFiles>>, pages: SelectedPages }) {
  const bindings = new Bindings(project, root)
  const input = await bindings.read(entry, sources?.files)
  try {
    return await assemble(bindings, input, sources?.pages)
  } catch (error) {
    if (!(error instanceof ApiError) || !protectedUse(bindings)) throw error
    const { span, message, suggestion, related } = withoutDetails(error.diagnostic)
    throw new ApiError(span!, message, suggestion, related)
  }
}

async function assemble(bindings: Bindings, input: Awaited<ReturnType<Bindings["read"]>>, pages?: SelectedPages) {
  const { scopes, application, assembly, lineStarts, revision } = input
  const selected = selection(new Reader(bindings), application)
  const modules = []
  const groups = []
  for (const [directory, declarations] of scopes) {
    const owner = bindings.workspace.packages.get(directory)!
    const { groups: declared, ...scope } = await moduleInput(bindings, declarations, selected, pages)
    groups.push(...declared)
    modules.push({ moduleId: owner.identity.id, ...scope })
  }
  for (const item of selected.values()) {
    check(false, item, "只能选用具名导出的 api.operations 集合")
  }
  // 提供方可能比调用方先解析，等全部操作核对完再判断函数用途。
  for (const declarations of scopes.values()) {
    for (const node of declarations) {
      if (ts.isFunctionDeclaration(node)) {
        check(bindings.usedFunctions.has(node), node, "仅支持用作筛选条件或同步服务转调的具名函数")
      }
    }
  }
  const span: SourceSpan = location(application.expression)
  return {
    revision, lineStarts, modules,
    assembly: { ...assembly, application: { id: identity(application), span }, groups },
  }
}
