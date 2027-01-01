import type { ConsumerFacts } from "@nowui/compiler"
import { isDeepStrictEqual as equal } from "node:util"
import type { ApiGraph, SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, stateRead, type SourceBasis } from "./artifact.js"
import { matchGeneratedBatch, type GeneratedQuery } from "./generated.js"
import { singleCallInstalled } from "./client.js"
import { listRead } from "./list-generated.js"
import { list, location, only, record, text } from "./evidence.js"

type Basis = Omit<SourceBasis, "sourceMapSha256"> & {
  target: "web" | "app"
  providerRevision: string
  installation: Required<NonNullable<ConsumerFacts["installation"]>>
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("首显来源与本次编写、安装或投影不符")
}

type Files = { plan: Uint8Array; input: Uint8Array }
type ShowHost = {
  target: "browser" | "wechat"
  signal: AbortSignal
  clientBuild: string
  operationId: string
  frontend: Uint8Array
  candidate: Uint8Array
  show: Uint8Array
  columns?: Uint8Array
}

export type ShowFiles = Files & {
  host: ShowHost
  sourceMap: Uint8Array
  generated: ReadonlyMap<string, Uint8Array>
}
export type CurrentShow = () => (Basis & {
  signal: AbortSignal
  sourceMapSha256: string
  operationId: string
}) | undefined

// 两类首显共用直接请求、页面、操作与安装依据。仅受信原件保留导入及 await 的位置。
function querySource(artifact: ReturnType<typeof clientInput>, api: ApiGraph, basis: Basis,
  show: Record<string, unknown>) {
  const { origin, page, bindings, target, checkSpan } = artifact
  const site = (kind: string, raw: unknown) => {
    const span = location(raw)
    checkSpan(span)
    return { kind, span }
  }
  const query = record(show.query), update = record(show.update)
  const hook = site("onShow", show.hookSpan), write = site("setter", update.setterSpan)
  const receiver = site("receiver", update.receiverSpan), result = site("result", query.resultSpan)
  check(equal(target(receiver.span)?.span, result.span) && equal(target(write.span)?.span, show.setterSpan))
  check(bindings(location(page.declaration)).some(b => b.kind === "clientRoute" && equal(b.route, origin.initialRoute)))
  check(bindings(hook.span).some(b => b.kind === "clientPage" && equal(b.page.declaration, page.declaration) &&
    equal(b.page.span, page.span) && equal(b.page.setupSpan, page.setupSpan) &&
    equal(b.page.route?.pathSpan, page.pathSpan) && equal(b.page.hooks, [{ name: "onShow", span: hook.span }])))

  const input = record(query.input), operationId = text(query.operationId)
  const call = site("call", query.span), request = site("request", query.requestSpan)
  const operation = site("operation", query.operationSpan), argument = site("input", input.span)
  const calls = bindings(call.span).filter(b => b.kind === "clientCall")
  const original = calls[0]?.call
  check(calls.length === 1 && original && singleCallInstalled(original, basis.installation) && equal(original, {
    operationId, name: query.name, span: call.span, requestSpan: request.span,
    operationSpan: operation.span, inputSpan: argument.span,
  }))
  for (const { span } of [hook, call, request, operation, argument]) {
    const paths = bindings(span).filter(b => b.kind === "clientRequest")
    check(paths.length === 1 && equal(paths[0]?.span, call.span) &&
      equal(paths[0]?.origin, { kind: "lifecycle", span: hook.span, via: [] }))
  }

  // 端构建、提供方构建和消费修订分别核对。仅查询实际绑定的一个根。
  const candidate = { consumerProjectId: basis.installation.consumerProjectId, target: basis.target,
    candidateId: text(query.candidateId) }
  const [answer] = api.query({ revision: basis.providerRevision, buildId: text(query.buildId),
    candidate, roots: [{ operationId }] }).results
  check(answer?.kind === "operation" && "candidate" in answer && answer.candidate &&
    answer.origin.name === original.name && answer.candidate.providerApplicationId === query.providerApplicationId)
  const projection = answer.candidate, installed = projection.consumer
  check(installed?.kind === "installation" && installed.status === "checked" && installed.revision === basis.revision &&
    installed.artifacts.kind === "matched" && equal(installed.calls, [original]) &&
    equal({ ...installed.installation, files: installed.artifacts.files }, basis.installation))
  const requestImport = record(query.requestImport), operationImport = record(query.operationImport)
  return { answer, projection, input, update, hook, result, call, request, operation, argument, receiver, write, site,
    imports: [
      site("requestImport", requestImport.importSpan), site("requestBinding", requestImport.bindingSpan),
      site("operationImport", operationImport.importSpan), site("operationBinding", operationImport.bindingSpan),
    ], awaited: site("await", query.awaitSpan) }
}

function locate(artifact: ReturnType<typeof clientInput>, api: ApiGraph, basis: Basis) {
  const { page, body, bindings } = artifact
  const show = record(body.show), label = record(show.text)
  const { init, initial, read: display, readBound, elements, bound } = stateRead(artifact, page, body, show)
  const { projection, input, update, hook, result, call, request, operation, argument, receiver, write,
    imports, awaited, site } = querySource(artifact, api, basis, show)
  check(body.state === undefined && elements.length === 1 && readBound && bound(write.span, show.setterSpan))
  const inputName = site("inputName", input.nameSpan)
  const names = bindings(inputName.span).filter(b => b.kind === "declaration")
  check(names.length === 1 && names[0]?.kind === "declaration" && names[0].declaration.name === input.name)
  const contract = projection.contract
  check(contract.kind === "query" && contract.input.kind === "uuid" && contract.input.name === input.name &&
    contract.output.kind === "nullableObject" && contract.output.name === update.object &&
    (update.kind === "text" || update.kind === "uuid") && list(contract.output.fields).some(raw => {
      const field = record(raw)
      return field.name === update.field && field.kind === update.kind && field.nullable === false
    }))
  const filter = projection.input.find(p => p.path === input.name)
  const column = projection.output.find(p => p.path === update.object + "." + update.field)
  check(filter && column)
  // 只有原件能证明等待、字段访问和空值回退的位置。原文与业务值不进入结果。
  return {
    client: [init, site("stateImport", show.importSpan), initial, site("binding", show.bindingSpan),
      site("setterBinding", show.setterSpan), hook,
      ...imports, result, awaited, call, request, operation, argument, inputName,
      site("inputValue", input.valueSpan), site("update", update.span), write, site("expression", update.expressionSpan),
      receiver, site("object", update.objectSpan), site("field", update.fieldSpan), site("fallback", update.fallbackSpan),
      site("text", label.span), site("textTag", label.tagSpan), site("textImport", label.importSpan), display],
    provider: [{ kind: "filter", span: location(filter.span) }, { kind: "read", span: location(column.span) }],
  }
}

export function showSources(graph: SourceGraph, api: ApiGraph, files: Files,
  current: () => (Basis & { signal: AbortSignal }) | undefined) {
  return bindArtifact(current, basis => locate(clientInput(graph, basis, files), api, basis))
}

// 同一端构建可以有不同模板。独立核本次映射和宿主原件，列表另核列约束。
export function showGenerated(graph: SourceGraph, api: ApiGraph, files: ShowFiles, current: CurrentShow) {
  let read = showBatch(graph, api, files, current)
  if (!read) return
  return (query: GeneratedQuery) => {
    const result = read?.([query])?.[0]
    if (!result) read = undefined
    return result
  }
}

export function showBatch(graph: SourceGraph, api: ApiGraph, files: ShowFiles, current: CurrentShow) {
  return bindArtifact(current, (basis, guard, queries: readonly GeneratedQuery[]) => {
    const { host } = files
    const target = basis.target === "web" ? "browser" : "wechat"
    check(host.signal === guard.signal && host.operationId === text(basis.operationId) &&
      host.clientBuild === basis.buildId && host.target === target && guard.active())
    const { sourceMap, generated } = files
    check(hash(sourceMap) === basis.sourceMapSha256)
    const artifact = clientInput(graph, basis, files)
    const rows = artifact.body.showList !== undefined
    const show = record(rows ? artifact.body.showList : artifact.body.show), request = record(show.query)
    // 从宿主持有的紧凑原件重算整份候选身份，后续还须命中已核安装。
    const candidate = read(host.candidate)
    check(basis.operationId === request.operationId && Buffer.compare(host.frontend, files.input) === 0 &&
      Buffer.compare(host.show, Buffer.from(JSON.stringify(show))) === 0 &&
      candidate.candidateId === request.candidateId &&
      hash(JSON.stringify({ ...candidate, candidateId: "" })) === candidate.candidateId)
    const columns = host.columns
    check(rows ? columns instanceof Uint8Array : !("columns" in host))
    const collection = rows ? locateList(artifact, api, basis, columns) : undefined
    const client = collection ? [...collection.client, ...collection.frontend] : locate(artifact, api, basis).client
    function site(kind: string, from = kind) {
      const original = client.find(item => item.kind === from)
      check(original)
      return { kind, span: original.span }
    }
    // 列表只生成正文循环，行键仍由宿主核对，没有对应的模板读取位置。
    const state = site("state"), initial = site("initial"), update = site("update", "setter")
    const onShow = site("show", "onShow"), operation = site("operation")
    const call = site("query", "call"), display = site("read", rows ? "expression" : "read")
    const paths = new Map<string, typeof client>()
    if (basis.target === "web") {
      paths.set("app/Read.jsx", rows
        ? [state, initial, site("items"), display, update, onShow, operation, call, site("list")]
        : [state, initial, update, onShow, operation, call, display])
      paths.set("app/base.css", [])
      paths.set("app/layout.jsx", [])
      paths.set("app/page.jsx", [])
    } else {
      paths.set("pages/home/index.js", [update, operation, state, initial, onShow, call])
      paths.set("pages/home/index.wxml", [display])
      for (const path of ["app.js", "app.json", "app.wxss", "pages/home/index.json"]) paths.set(path, [])
    }
    const matches = matchGeneratedBatch({ target, buildId: basis.buildId }, read(sourceMap), generated,
      { sites: [...paths.values()].flat(), files: paths, layout: false, complete: true }, queries)
    return queries.map((query, i) => {
      if ("span" in query && !basis.sources.some(s => s.file === query.span.file && query.span.end <= s.length)) return
      return matches[i]
    })
  })
}

// 按计划和已验客户端原件核位置。当前绑定由宿主独立核同端完整组与所选操作。
export function showListSources(graph: SourceGraph, api: ApiGraph, files: Files,
  current: () => (Basis & { operationId: string; signal: AbortSignal }) | undefined) {
  return bindArtifact(current, basis => locateList(clientInput(graph, basis, files), api, basis))
}

function locateList(artifact: ReturnType<typeof clientInput>, api: ApiGraph,
  basis: Basis & { operationId: string }, columns?: Uint8Array) {
  check(basis.target === "web")
  const { page, plan, body, bindings } = artifact
  check(record(artifact.origin.application).id === basis.installation.consumerProjectId)
  only(body, ["span", "tagSpan", "importSpan", "texts", "showList"])
  check(record(plan.document).address === "/" && plan.destination === undefined && plan.pushTarget === undefined &&
    page.parameter === undefined && !list(body.texts).length)
  const show = record(body.showList), spec = record(show.list)
  check(spec.rows === undefined && record(show.query).operationId === basis.operationId)
  const { answer, projection, input, update, hook, result, call, request, operation, argument, receiver, write,
    site, imports, awaited } = querySource(artifact, api, basis, show)
  const { input: params, output } = projection.contract
  check(answer.origin.id === basis.operationId && answer.origin.kind === "query" && !answer.nextOffset &&
    projection.contract.kind === "query" && params.kind === "page" && !list(params.fields).length &&
    output.kind === "page" && output.name === "list" && output.maxItems === params.maxPageSize &&
    list(output.fields).length === 2 && equal(input, { span: argument.span }))

  const { parent, loop, display, item, array, expression, receiver: row, field, source } = listRead(artifact, spec)
  check(parent.children.filter(c => c.kind === "element").length === 1)
  check(!item.aliases && item.declarations.length === 1 && !equal(item.itemsSpan, item.sourceSpan) &&
    source && source.name === spec.textField && source.name !== item.rowKey)
  const keySite = site("keyType", item.declarations[0])
  const keys = bindings(keySite.span).filter(b => b.kind === "declaration")
  check(keys.length === 1 && keys[0]?.kind === "declaration" && keys[0].declaration.name === item.rowKey)

  const init = site("state", show.span), first = site("binding", item.sourceSpan)
  const setter = site("setterBinding", show.setterSpan), initial = site("initial", array)
  const assignment = site("update", update.span), value = site("argument", update.argumentSpan)
  const member = site("member", update.memberSpan), sdk = site("stateImport", show.importSpan)
  check(sdk.span.file === init.span.file && bindings(sdk.span).some(b => b.kind === "clientSdk"))
  check(bindings(init.span).some(b => b.kind === "clientState" && equal(b.state, {
    owner: page.declaration, span: init.span, bindings: [first.span, setter.span], initialSpan: initial.span,
  })))
  const expected = { querySpan: call.span, resultSpan: result.span, stateSpan: init.span, callSpan: assignment.span,
    setterSpan: write.span, receiverSpan: receiver.span, argumentSpan: value.span, memberSpan: member.span }
  const updates = bindings(hook.span).filter(b => b.kind === "clientListUpdate")
  check(updates.length === 1 && equal(updates[0]?.update, expected))

  // 公开别名以本次根操作的投影路径反查，本地行类型不能证明服务端列身份。
  const fields = list(output.fields).map(record)
  function column(name: string, kind: "primaryKey" | "text") {
    const field = fields.find(f => f.name === name)
    const path = projection.output.find(p => p.path === output.name + "." + name)
    const use = answer.uses.find(u => u.path === path?.source && u.role === "read")
    check(field?.nullable === false && field.kind === (kind === "primaryKey" ? "uuid" : kind) &&
      path && use?.reference && use.output === name && equal(path.span, use.span) && !use.join &&
      use.permission === "read" && !use.field.nullable && use.field.kind === kind &&
      use.field.modelId === answer.origin.model.id && use.field.moduleId === answer.origin.model.moduleId)
    return { field: use.field, span: location(use.reference) }
  }
  const key = column(item.rowKey, "primaryKey"), valueColumn = column(source.name, "text")
  const orders = answer.uses.filter(u => u.role === "order"), order = orders[0]
  check(key.field.id !== valueColumn.field.id && orders.length === 1 && order?.reference &&
    order.permission === "order" && !order.join && order.direction === "asc" && equal(order.field, key.field))

  if (columns) {
    // 按实际投影别名和原列上限重建固定字节。重排、缺项或附加字段均不相符。
    const maxLength = valueColumn.field.maxLength
    check(maxLength && params.defaultPageSize && output.maxItems &&
      Buffer.compare(columns, Buffer.from(JSON.stringify({ key: item.rowKey, text: source.name,
        defaultPageSize: params.defaultPageSize, maxItems: output.maxItems, maxLength }))) === 0)
  }

  // 区分图中可逐处反查的绑定、仅由受信编译原件给出的位置及提供方使用点。
  return {
    client: [hook, call, request, operation, argument, result, receiver, member, assignment, write, value,
      init, sdk, first, setter, initial, site("list", loop.tagSpan), site("items", item.itemsSpan),
      site("rowKey", item.keySpan), keySite, site("row", item.rowSpan), site("text", display.tagSpan),
      site("rowUse", row), site("field", field), site("textType", source.span)],
    frontend: [site("render", page.renderSpan), ...imports, awaited, site("expression", expression)],
    provider: [{ kind: "operation", span: location(answer.origin.span) }, { kind: "key", span: key.span },
      { kind: "read", span: valueColumn.span }, { kind: "order", span: location(order.reference) }],
  }
}
