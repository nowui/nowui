import type { Declaration, SourceSpan } from "@nowui/compiler"
import { flag, list, location, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"
import type { OperationOrigin } from "./operation.js"

function owner(raw: unknown) {
  const data = record(raw)
  return { id: text(data.id), name: text(data.name), version: text(data.version), manifest: text(data.manifest) }
}

interface Group {
  module: ReturnType<typeof owner>
  name: string
  span: SourceSpan
  selectedAt: SourceSpan | null
}

export interface Membership {
  role: "member"
  group: Group
  member: Declaration
  declaration: SourceSpan
}

/** 从根操作到执行点依次读取。私有函数只有当前构建的声明位置。 */
export function serviceCalls(raw: unknown) {
  if (raw === undefined) return []
  return list(raw).map(value => {
    const edge = record(value)
    return {
      serviceId: edge.serviceId === null ? null : text(edge.serviceId),
      moduleId: text(edge.moduleId), name: text(edge.name),
      declaration: location(edge.declaration), call: location(edge.call),
      argument: location(edge.argument), parameter: location(edge.parameter),
    }
  })
}

interface ServiceSite {
  role: "serviceCall"
  operation: OperationOrigin
  index: number
  callerModuleId: string
  service: ReturnType<typeof serviceCalls>[number]
}

export type AssemblySite = Membership | ServiceSite | { role: "group"; group: Group } | {
  role: "import"
  consumerId: string
  providerId: string
  specifier: string
  target: string
  reexport: boolean
  span: SourceSpan
}

/** 导入、集合成员、应用选用分别索引。导入所在文件不能证明应用选用了其中的任何操作。 */
export function assembly(raw: unknown, bind: (site: AssemblySite, ...spans: SourceSpan[]) => void) {
  const data = record(raw)
  const project = owner(data.project)
  const app = record(data.application)
  const application = { id: text(app.id), span: location(app.span) }
  const context = { project, application, sdkVersion: text(data.sdkVersion), sdkAbi: text(data.sdkAbi) }
  const modules = new Map<string, { owner: Group["module"]; sites: AssemblySite[] }>()
  const members = new Map<string, Membership>()
  for (const item of [project, ...list(data.modules).map(owner)]) {
    if (modules.has(item.id)) throw new Error("计划中的包身份重复")
    modules.set(item.id, { owner: item, sites: [] })
  }

  function lookup(id: string) {
    const entry = modules.get(id)
    if (!entry) throw new Error("无法定位声明所属的包")
    return entry
  }

  for (const raw of list(data.imports)) {
    const item = record(raw)
    const site: AssemblySite = {
      role: "import", consumerId: text(item.consumerId), providerId: text(item.providerId),
      specifier: text(item.specifier), target: text(item.target), reexport: flag(item.reexport),
      span: location(item.span),
    }
    lookup(site.consumerId).sites.push(site)
    if (site.consumerId !== site.providerId) lookup(site.providerId).sites.push(site)
    bind(site, site.span)
  }

  for (const raw of list(data.groups)) {
    const item = record(raw)
    const entry = lookup(text(item.moduleId))
    const group = {
      module: entry.owner, name: text(item.name), span: location(item.span),
      selectedAt: item.selectedAt === null ? null : location(item.selectedAt),
    }
    const sites = group.selectedAt ? [group.span, group.selectedAt] : [group.span]
    const site = { role: "group" as const, group }
    entry.sites.push(site)
    bind(site, application.span, ...sites)
    for (const raw of list(item.members)) {
      const data = record(raw)
      const member = { id: text(data.id), name: text(data.name), span: location(data.span) }
      if (members.has(member.id)) throw new Error("同一操作重复出现在集合内")
      const link: Membership = { role: "member", group, member, declaration: location(data.declaration) }
      members.set(member.id, link)
      entry.sites.push(link)
      bind(link, ...sites, member.span, link.declaration)
    }
  }
  const callers = new Map<string, ServiceSite[]>()
  function registerCalls(operation: OperationOrigin, calls: ReturnType<typeof serviceCalls>) {
    let callerModuleId = operation.moduleId
    for (const [index, service] of calls.entries()) {
      const site: ServiceSite = { role: "serviceCall", operation, index, callerModuleId, service }
      const { serviceId, moduleId, declaration, call, argument, parameter } = service
      if (moduleId !== operation.model.moduleId) throw new Error("Service 调用与查询模型所属的包不一致")
      if (serviceId) {
        const sites = callers.get(serviceId) ?? []
        const prior = sites[0]?.service
        if (prior && (prior.moduleId !== moduleId || prior.name !== service.name ||
          spanKey(prior.declaration) !== spanKey(declaration))) {
          throw new Error("同一 Service 身份指向多个声明")
        }
        sites.push(site)
        callers.set(serviceId, sites)
      } else if (callerModuleId !== moduleId) throw new Error("跨包调用缺少公开 Service 身份")
      lookup(callerModuleId).sites.push(site)
      if (callerModuleId !== moduleId) lookup(moduleId).sites.push(site)
      bind(site, declaration, call, argument, parameter, operation.execute)
      callerModuleId = moduleId
    }
  }
  return { context, modules, members, callers, registerCalls }
}

export function checkSelection(membership: Membership | undefined, operation: Declaration & { moduleId: string }) {
  if (!membership?.group.selectedAt || membership.group.module.id !== operation.moduleId ||
    membership.member.name !== operation.name || spanKey(membership.declaration) !== spanKey(operation.span)) {
    throw new Error("操作与应用选用的集合成员不一致")
  }
}
