import type { Declaration, SourceSpan } from "@nowui/compiler"
import { posix } from "node:path"
import { flag, list, location, only, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"
import type { Lock, OperationOrigin } from "./operation.js"

function owner(raw: unknown) {
  const data = record(raw)
  return { id: text(data.id), name: text(data.name), version: text(data.version), manifest: text(data.manifest) }
}

function ordinaryPath(path: string) {
  return !/[\\:?#%\p{Cc}]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..")
}

// 包清单本身可位于工程上级。只检查从包根到声明处的路径，不按机器工作目录解析。
export function moduleFile(manifest: string, file: string) {
  const prefix = manifest.slice(0, manifest.lastIndexOf("/") + 1)
  const local = file.slice(prefix.length)
  if (manifest !== prefix + "package.json" || !ordinaryPath(manifest.replace(/^(\.\.\/)+/, "")) ||
    !file.startsWith(prefix) || !ordinaryPath(local)) throw new Error("声明文件不属于对应模块")
  return local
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

function serviceLock(raw: unknown) {
  const data = record(raw)
  only(data, ["lockId", "slot", "argument", "parameter", "typeSpan"])
  return {
    lockId: text(data.lockId), slot: text(data.slot), argument: location(data.argument),
    parameter: location(data.parameter), typeSpan: location(data.typeSpan),
  }
}

/** 从根操作到执行点依次读取。私有函数只有当前构建的声明位置。 */
export function serviceCalls(raw: unknown) {
  if (raw === undefined) return []
  return list(raw).map(value => {
    const edge = record(value)
    if ("access" in edge) throw new Error("服务调用不能声明根操作访问例外")
    return {
      serviceId: edge.serviceId === null ? null : text(edge.serviceId),
      moduleId: text(edge.moduleId), name: text(edge.name),
      declaration: location(edge.declaration), call: location(edge.call),
      argument: location(edge.argument), parameter: location(edge.parameter),
      ...(edge.lock !== undefined && { lock: serviceLock(edge.lock) }),
    }
  })
}

export type ServiceCall = ReturnType<typeof serviceCalls>[number]

// 服务执行点可能在另一个模块。根操作的访问声明只能在首次转调之前。
export function rootAccess(raw: unknown, op: OperationOrigin, manifest: string,
  boundary: SourceSpan): NonNullable<OperationOrigin["access"]> {
  const data = record(raw)
  const mode = data.mode
  if ((mode !== "authenticated" && mode !== "public") || Object.keys(data).length !== 2) {
    throw new Error("根操作访问例外须指定合法模式和声明位置")
  }
  const span = location(data.span)
  moduleFile(manifest, span.file)
  if (span.file !== op.span.file || span.file !== boundary.file ||
    op.span.start >= op.span.end || op.span.end >= span.start ||
    span.end - span.start < mode.length + 2 || span.end >= boundary.start || boundary.start >= boundary.end) {
    throw new Error("访问例外须定位到根操作声明和执行点之间的访问字面量")
  }
  return { mode, span }
}

interface ServiceSite {
  role: "serviceCall"
  operation: OperationOrigin
  index: number
  callerModuleId: string
  service: ServiceCall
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

type ImportSite = Extract<AssemblySite, { role: "import" }>

function reachable(files: string[], edges: Map<string, string[]>) {
  const seen = new Set(files)
  for (const file of seen) {
    for (const target of edges.get(file) ?? []) seen.add(target)
  }
  return seen
}

// 文件边只能证明可达性。逐名导出、别名和绑定由编译器核实。
function groupSources(group: Group, projectId: string, application: SourceSpan, imports: ImportSite[]) {
  const { module, span } = group
  const root = module.manifest.slice(0, -"/package.json".length)
  const local = (path: string) => ordinaryPath(path) && !path.split("/").includes("node_modules")
  function source(file: string) {
    return file.startsWith(root + "/") && file.endsWith(".ts") && !file.endsWith(".d.ts") &&
      local(file.slice(root.length + 1))
  }
  if (module.id === projectId || !module.manifest.endsWith("/package.json") ||
    !local(root.replace(/^(?:\.\.\/)+/, "")) || !source(span.file)) {
    throw new Error("选用集合的声明须属于实际模块")
  }
  const exports = new Map<string, string[]>()
  const exportedBy = new Map<string, string[]>()
  const direct: string[] = []
  function edge(map: Map<string, string[]>, from: string, to: string) {
    const targets = map.get(from)
    if (targets) targets.push(to)
    else map.set(from, [to])
  }
  for (const { consumerId, providerId, span: site, specifier, target, reexport } of imports) {
    if (consumerId !== module.id || providerId !== module.id || site.start >= site.end ||
      !source(site.file) || !source(target) || !/^\.{1,2}\//.test(specifier) ||
      !specifier.endsWith(".js") || specifier.includes("//") ||
      posix.join(posix.dirname(site.file), specifier.slice(0, -3) + ".ts") !== target) continue
    if (reexport) {
      edge(exports, site.file, target)
      edge(exportedBy, target, site.file)
    } else if (site.file === span.file && site.end <= span.start) direct.push(target)
  }
  const entries = reachable([span.file], exportedBy)
  let found = false
  for (const site of imports) {
    if (site.consumerId !== projectId || site.span.file !== application.file || !entries.has(site.target)) continue
    const path = site.specifier.slice(module.name.length + 1)
    if (site.providerId !== module.id || site.reexport || site.span.start >= site.span.end ||
      site.span.end > application.start || !site.specifier.startsWith(module.name + "/") ||
      /\p{White_Space}/u.test(site.specifier) || !local(path) || path !== "api" && !path.startsWith("api/")) {
      throw new Error("选用集合须从所属模块的公开 API 入口直接导入")
    }
    found = true
  }
  if (!found) throw new Error("应用缺少选用集合的公开入口导入")
  const members = reachable(direct, exports)
  members.add(span.file)
  return members
}

/** 导入、集合成员、应用选用分别索引。导入所在文件不能证明应用选用了其中的任何操作。 */
export function assembly(raw: unknown, bind: (site: AssemblySite, ...spans: SourceSpan[]) => void) {
  const data = record(raw)
  const project = owner(data.project)
  const app = record(data.application)
  const application = { id: text(app.id), span: location(app.span) }
  if (application.span.file !== "src/main.ts" || application.span.start >= application.span.end) {
    throw new Error("应用声明须定位到源码入口")
  }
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

  const imports: ImportSite[] = []
  for (const raw of list(data.imports)) {
    const item = record(raw)
    const site: AssemblySite = {
      role: "import", consumerId: text(item.consumerId), providerId: text(item.providerId),
      specifier: text(item.specifier), target: text(item.target), reexport: flag(item.reexport),
      span: location(item.span),
    }
    imports.push(site)
    lookup(site.consumerId).sites.push(site)
    if (site.consumerId !== site.providerId) lookup(site.providerId).sites.push(site)
    bind(site, site.span)
  }

  const ranges: SourceSpan[] = []
  for (const raw of list(data.groups)) {
    const item = record(raw)
    const entry = lookup(text(item.moduleId))
    const group = {
      module: entry.owner, name: text(item.name), span: location(item.span),
      selectedAt: item.selectedAt === null ? null : location(item.selectedAt),
    }
    const { selectedAt, span } = group
    if (selectedAt) {
      if (selectedAt.file !== application.span.file || selectedAt.start <= application.span.start ||
        selectedAt.end >= application.span.end || selectedAt.start >= selectedAt.end) {
        throw new Error("集合选用位置须在本次应用声明内")
      }
      ranges.push(selectedAt)
    }
    const sources = selectedAt && groupSources(group, project.id, application.span, imports)
    const entries = list(item.members)
    if (span.file === application.span.file || !entries.length) throw new Error("集合须在入口外声明并包含操作")
    let end = span.end
    const sites = group.selectedAt ? [group.span, group.selectedAt] : [group.span]
    const site = { role: "group" as const, group }
    entry.sites.push(site)
    bind(site, application.span, ...sites)
    for (const raw of entries) {
      const data = record(raw)
      const member = { id: text(data.id), name: text(data.name), span: location(data.span) }
      if (member.span.file !== span.file || member.span.start < end || member.span.start >= member.span.end) {
        throw new Error("集合成员须按原顺序位于本集合声明之后")
      }
      end = member.span.end
      if (members.has(member.id)) throw new Error("同一操作重复出现在集合内")
      const link: Membership = { role: "member", group, member, declaration: location(data.declaration) }
      if (sources && !sources.has(link.declaration.file)) throw new Error("选用成员缺少本模块的声明或直接导入来源")
      members.set(member.id, link)
      entry.sites.push(link)
      bind(link, ...sites, member.span, link.declaration)
    }
    ranges.push({ ...span, end })
  }
  // 声明区间含最后一个成员。操作定义可以位于其他文件。
  ranges.sort((a, b) => a.file === b.file ? a.start - b.start : a.file < b.file ? -1 : 1)
  for (let i = 1; i < ranges.length; i++) {
    const previous = ranges[i - 1]!
    const current = ranges[i]!
    if (previous.file === current.file && previous.end > current.start) {
      throw new Error("操作集合的声明或选用位置重叠")
    }
  }
  const callers = new Map<string, ServiceSite[]>()
  function registerCalls(operation: OperationOrigin, calls: ReturnType<typeof serviceCalls>) {
    let callerModuleId = operation.moduleId
    for (const [index, service] of calls.entries()) {
      const site: ServiceSite = { role: "serviceCall", operation, index, callerModuleId, service }
      const { serviceId, moduleId, declaration, call, argument, parameter, lock } = service
      if (moduleId !== operation.model.moduleId) throw new Error("Service 调用与读写模型所属的包不一致")
      if (serviceId) {
        const sites = callers.get(serviceId) ?? []
        const prior = sites[0]?.service
        if (prior && (prior.moduleId !== moduleId || prior.name !== service.name ||
          spanKey(prior.declaration) !== spanKey(declaration) || spanKey(prior.parameter) !== spanKey(parameter))) {
          throw new Error("同一 Service 身份指向多个声明")
        }
        const old = prior?.lock
        if (prior && (old?.lockId !== lock?.lockId || old && lock && (
          spanKey(old.parameter) !== spanKey(lock.parameter) || spanKey(old.typeSpan) !== spanKey(lock.typeSpan)
        ))) {
          throw new Error("同一 Service 声明的锁身份、形参和类型引用须一致")
        }
        sites.push(site)
        callers.set(serviceId, sites)
      } else if (callerModuleId !== moduleId) throw new Error("跨包调用缺少公开 Service 身份")
      lookup(callerModuleId).sites.push(site)
      if (callerModuleId !== moduleId) lookup(moduleId).sites.push(site)
      bind(site, declaration, call, argument, parameter, operation.execute)
      if (lock) bind(site, lock.argument, lock.parameter, lock.typeSpan)
      callerModuleId = moduleId
    }
  }

  // 受保护计划也会通过包和未选集合反查来源。构建摘要不能证明路径属于声明方。
  function checkProtectedPaths() {
    if (project.manifest !== "package.json") throw new Error("应用清单须位于工程根目录")
    for (const { owner, sites } of modules.values()) {
      moduleFile(owner.manifest, owner.manifest)
      for (const site of sites) {
        if (site.role === "group") moduleFile(owner.manifest, site.group.span.file)
        if (site.role === "member") moduleFile(owner.manifest, site.declaration.file)
        if (site.role !== "import" || site.consumerId !== owner.id) continue
        const provider = lookup(site.providerId).owner
        const source = moduleFile(owner.manifest, site.span.file)
        moduleFile(provider.manifest, site.target)
        if (owner.id === provider.id) {
          const relative = site.specifier
          const local = posix.join(posix.dirname(source), relative)
          if (!/^\.{1,2}\//.test(relative) || !relative.endsWith(".js") || !ordinaryPath(local) ||
            !ordinaryPath(relative.replace(/^(?:\.{1,2}\/)+/, ""))) {
            throw new Error("包内导入须使用本包相对路径")
          }
        } else if (!ordinaryPath(site.specifier) || !site.specifier.startsWith(provider.name + "/")) {
          throw new Error("跨包导入须使用提供方的公开子路径")
        }
      }
    }
  }

  function checkLockProvider(op: OperationOrigin, lock: Lock, service?: ServiceCall) {
    const provider = lookup(lock.moduleId).owner
    const directory = posix.dirname(provider.manifest)
    if (lock.declarationSpan.file !== posix.join(directory, "locks.ts")) {
      throw new Error("锁声明须来自实际写入模块的 locks.ts")
    }
    if (!service) return
    const caller = lookup(op.moduleId)
    if (op.moduleId === project.id || provider.id === project.id) throw new Error("带锁服务须连接两个不同的模块")
    moduleFile(caller.owner.manifest, op.span.file)
    const prefix = provider.name + "/"
    function directImport(file: string) {
      for (const site of caller.sites) {
        if (site.role !== "import" || site.reexport || site.consumerId !== op.moduleId ||
          site.providerId !== provider.id || site.span.file !== op.span.file || site.target !== file) continue
        if (!site.specifier.startsWith(prefix) || !ordinaryPath(site.specifier.slice(prefix.length)) ||
          /\p{White_Space}/u.test(site.specifier) || site.span.end > op.span.start) {
          throw new Error("服务和锁须从提供方的有效公开子路径直接导入")
        }
        return site
      }
      throw new Error("带锁删除须在根操作文件直接导入提供方的服务和锁")
    }
    const serviceImport = directImport(service.declaration.file)
    const lockImport = directImport(lock.declarationSpan.file)
    if (serviceImport.specifier === lockImport.specifier ||
      serviceImport.span.start < lockImport.span.end && lockImport.span.start < serviceImport.span.end) {
      throw new Error("服务与锁须有各自的公开子路径，导入位置不能重叠")
    }
    // 同一模块的直接删除也有请求行，不能借用那个入口的字段位置。
    for (const file of [service.declaration.file, lock.foreignKey.span.file]) {
      const local = moduleFile(provider.manifest, file)
      if (local === "api.ts" || local.startsWith("api/")) {
        throw new Error("服务和请求外键须来自提供方的非入口声明")
      }
    }
  }
  return { context, modules, members, callers, registerCalls, checkLockProvider, checkProtectedPaths }
}

export function checkSelection(membership: Membership | undefined, operation: Declaration & { moduleId: string }) {
  if (!membership?.group.selectedAt || membership.group.module.id !== operation.moduleId || membership.member.id !== operation.id ||
    membership.member.name !== operation.name || spanKey(membership.declaration) !== spanKey(operation.span)) {
    throw new Error("操作与应用选用的集合成员不一致")
  }
}
