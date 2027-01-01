import type { ConsumerFacts } from "@nowui/compiler"
import { isDeepStrictEqual as equal } from "node:util"
import type { ApiGraph, SourceGraph } from "./index.js"
import { clientPlan, hash, read, stateRead, type SourceBasis } from "./artifact.js"
import { matchGenerated, type GeneratedQuery } from "./generated.js"
import { singleCallInstalled } from "./client.js"
import { list, location, record, text } from "./evidence.js"

type Basis = Omit<SourceBasis, "sourceMapSha256"> & {
  target: "web" | "app"
  providerRevision: string
  installation: NonNullable<ConsumerFacts["installation"]>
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
}

function locate(graph: SourceGraph, api: ApiGraph, basis: Basis, files: Files, host?: ShowHost) {
  const web = basis.target === "web"
  const artifact = clientPlan(graph, basis, web, files.plan)
  const { plan, origin, bindings, target } = artifact
  const root = record(web ? plan.document : plan.root)
  const page = record(root.page), body = record(web ? root.body : root.content)
  const { compilerVersion, revision, ...source } = origin
  check((web || basis.target === "app") && text(compilerVersion) && hash(files.input) === revision &&
    equal(read(files.input), { kind: "client", target: basis.target, ...source,
      page: { ...page, path: web ? root.address : root.route, root: body } }))
  const show = record(body.show), query = record(show.query), update = record(show.update), label = record(show.text)
  const { init, initial, read: display, readBound, elements, bound, site } = stateRead(artifact, page, body, show)
  const hook = site("onShow", show.hookSpan), write = site("setter", update.setterSpan)
  const receiver = site("receiver", update.receiverSpan), result = site("result", query.resultSpan)
  check(body.state === undefined && elements.length === 1 && readBound && bound(write.span, show.setterSpan) &&
    equal(target(receiver.span)?.span, result.span))
  check(bindings(location(page.declaration)).some(b => b.kind === "clientRoute" && equal(b.route, origin.initialRoute)))
  check(bindings(hook.span).some(b => b.kind === "clientPage" && equal(b.page.declaration, page.declaration) &&
    equal(b.page.route?.pathSpan, page.pathSpan) && equal(b.page.hooks, [{ name: "onShow", span: hook.span }])))

  const input = record(query.input), operationId = text(query.operationId)
  if (host) {
    // 从宿主持有的紧凑原件重算整份候选身份，后续还须命中已核安装。
    const candidate = read(host.candidate)
    check(host.target === (web ? "browser" : "wechat") && host.clientBuild === basis.buildId &&
      host.operationId === operationId && Buffer.compare(host.frontend, files.input) === 0 &&
      Buffer.compare(host.show, Buffer.from(JSON.stringify(show))) === 0 &&
      candidate.candidateId === query.candidateId &&
      hash(JSON.stringify({ ...candidate, candidateId: "" })) === candidate.candidateId)
  }
  const call = site("call", query.span), request = site("request", query.requestSpan)
  const operation = site("operation", query.operationSpan), argument = site("input", input.span)
  const inputName = site("inputName", input.nameSpan)
  const names = bindings(inputName.span).filter(b => b.kind === "declaration")
  check(names.length === 1 && names[0]?.kind === "declaration" && names[0].declaration.name === input.name)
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
  const requestImport = record(query.requestImport), operationImport = record(query.operationImport)
  // 只有原件能证明等待、字段访问和空值回退的位置。原文与业务值不进入结果。
  return {
    client: [init, site("stateImport", show.importSpan), initial, site("binding", show.bindingSpan),
      site("setterBinding", show.setterSpan), hook,
      site("requestImport", requestImport.importSpan), site("requestBinding", requestImport.bindingSpan),
      site("operationImport", operationImport.importSpan), site("operationBinding", operationImport.bindingSpan),
      result, site("await", query.awaitSpan), call, request, operation, argument, inputName,
      site("inputValue", input.valueSpan), site("update", update.span), write, site("expression", update.expressionSpan),
      receiver, site("object", update.objectSpan), site("field", update.fieldSpan), site("fallback", update.fallbackSpan),
      site("text", label.span), site("textTag", label.tagSpan), site("textImport", label.importSpan), display],
    provider: [{ kind: "filter", span: location(filter.span) }, { kind: "read", span: location(column.span) }],
  }
}

// 受信宿主仅在原批准与实际安装代次仍有效时返回同一份基准。重授须重新绑定。
function bind<B extends Basis & { signal: AbortSignal }, A extends unknown[], R>(current: () => B | undefined,
  inspect: (basis: Omit<B, "signal">, signal: AbortSignal, ...args: A) => R) {
  try {
    const original = current()
    if (!original || !(original.signal instanceof AbortSignal) || original.signal.aborted) return
    const { signal, ...snapshot } = original
    const basis = structuredClone(snapshot)
    let valid = true
    const active = () => {
      if (!valid || signal.aborted || current() !== original) return false
      const { signal: live, ...now } = original
      return live === signal && equal(now, basis) && !signal.aborted
    }
    return (...args: A) => {
      try {
        if (active()) {
          const result = inspect(basis, signal, ...args)
          if (active()) return result
        }
      } catch {
        // 旧件、缺证及宿主异常均不得返回部分映射或错误原文。
      }
      valid = false
    }
  } catch {
    return
  }
}

export function showSources(graph: SourceGraph, api: ApiGraph, files: Files,
  current: () => (Basis & { signal: AbortSignal }) | undefined) {
  return bind(current, basis => locate(graph, api, basis, files))
}

// 同一端构建可以有不同模板。独立核本次映射及宿主实持的三份原件，只返回生成位置。
export function showGenerated(graph: SourceGraph, api: ApiGraph,
  files: Files & { host: ShowHost; sourceMap: Uint8Array; generated: ReadonlyMap<string, Uint8Array> },
  current: () => (Basis & { signal: AbortSignal; sourceMapSha256: string }) | undefined) {
  return bind(current, (basis, signal, query: GeneratedQuery) => {
    const { host, sourceMap, generated } = files
    check(host.signal === signal && hash(sourceMap) === basis.sourceMapSha256)
    const { client } = locate(graph, api, basis, files, host)
    function site(kind: string, from = kind) {
      const original = client.find(item => item.kind === from)
      check(original)
      return { kind, span: original.span }
    }
    const state = site("state"), initial = site("initial"), update = site("update", "setter")
    const show = site("show", "onShow"), operation = site("operation")
    const call = site("query", "call"), display = site("read")
    const paths = new Map<string, typeof client>()
    if (basis.target === "web") {
      paths.set("app/Read.jsx", [state, initial, update, show, operation, call, display])
      paths.set("app/base.css", [])
      paths.set("app/layout.jsx", [])
      paths.set("app/page.jsx", [])
    } else {
      paths.set("pages/home/index.js", [update, operation, state, initial, show, call])
      paths.set("pages/home/index.wxml", [display])
      for (const path of ["app.js", "app.json", "app.wxss", "pages/home/index.json"]) paths.set(path, [])
    }
    return matchGenerated({ target: host.target, buildId: basis.buildId }, read(sourceMap), generated,
      { sites: [...paths.values()].flat(), files: paths, layout: false, complete: true }, query)
  })
}
