import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import { assembly, checkSelection, moduleFile, rootAccess, serviceCalls, type AssemblySite, type Membership } from "./assembly.js"
import { auditReader, type AuditScope, type BindAuditObservation } from "./audit-observation.js"
import { authentication, checkAuthenticationGroups, type Authentication } from "./authentication.js"
import { completeReceiptGroups as completeCandidateGroups, original, receiptReader,
  type ReceiptAuthority, type ReceiptInstallation } from "./receipt-candidate.js"
import { cacheReader, type BindCacheObservation, type CacheScope } from "./cache-observation.js"
import { candidateIndex, projectCandidate, type CandidateProjection, type CandidateRoot } from "./candidate.js"
import { checkCollectionCapacities } from "./collection.js"
import { saveConsumers } from "./collection-save.js"
import { checkBatchSites, isPrecondition, type VariantBranch } from "./command.js"
import { bindView, checkInstallation, consumerIndex, type AuthorizeView, type ConsumerEvidence, type ConsumerPage,
  type VerifiedViews, type ViewPurpose } from "./consumer.js"
import { currencyProjections, type CurrencyBinding, type CurrencyUpdate } from "./decimal.js"
import { deleteLockScope } from "./delete-lock.js"
import { count, list, location, only, permanentId, record, text } from "./evidence.js"
import { explain } from "./explain.js"
import { aggregateConsumers, consumers } from "./grouped.js"
import type { SourceGraph } from "./index.js"
import { sourcePlans } from "./source-links.js"
import { groupSet, type KeyGroup } from "./keys.js"
import { digest, maxRoots, ordered, page, readerKey, spanKey, type Page } from "./locations.js"
import { loginSessionReader, type BindLoginSession, type LoginSessionScope } from "./login-session.js"
import { deliveryReader, smsReader, type BindSmsAttempt, type BindSmsDelivery, type SmsDeliveryScope, type SmsScope } from "./sms-attempt.js"
import { storeReader, type BindStoreObservation, type LookupReader, type RotationReader, type StoreReader, type StoreScope } from "./store-observation.js"
import { switchSites } from "./switch.js"
import { migrationEvidence, switchEvidence, type MigrationEvidence, type SwitchEvidence } from "./migration.js"
import { model, operation, required, type ApiUse, type EnumValue, type FieldOrigin, type FieldSite,
  type OperationOrigin } from "./operation.js"
import { pageReader, type BindPageObservation, type BindRelatedPageObservation, type PageScope } from "./page-observation.js"
import { passwordBatchReader, type BindPasswordBatch } from "./password-batch.js"
import { passwordReader, type BindPasswordAttempt, type PasswordScope } from "./password-attempt.js"
import { protection, reportsOnly, type Invalidation } from "./protection.js"
import { checkProjectionEnd, checkSensitiveSites } from "./sensitive.js"
import { showBatch, showGenerated, type CurrentShow, type ShowFiles } from "./show.js"
import { bindShowQuery, type CurrentShowQuery } from "./show-query.js"
import { systemWrites, type SystemWrite } from "./system-fields.js"
import { collectRecords, execution } from "./trace.js"
import { selectedWrites, type WriteSite } from "./write-sites.js"

export interface ApiQuery {
  revision: string
  buildId: string
  targetDigest?: string
  candidate?: CandidateRoot
  roots: readonly ((
    // callOffset 续查消费源码的调用位置，offset 单独续查提供方字段用途。
    | { operationId: string; traceId?: string; inputPath?: readonly number[]; callOffset?: string }
    | { operationId: string; sampleId: string; verificationId: string }
    | { serviceId: string }
    | { lockId: string }
    | { moduleId: string }
    | { modelId: string; fieldId?: string; enumKey?: string; verificationId?: string }
    | { span: SourceSpan }
  ) & { offset?: string })[]
}

type Operation = ReturnType<typeof operation> & {
  serviceCalls?: ReturnType<typeof serviceCalls>
  systemWrites?: SystemWrite[]
}

type Projection = CandidateProjection & { consumer?: ConsumerPage }
type LockSite = Extract<FieldSite, { role: "lockCandidate" }>

type ModelItem = FieldOrigin | KeyGroup | CurrencyBinding | WriteSite | FieldSite | EnumValue
type ModelEntry = ReturnType<typeof model> & {
  items: ModelItem[]
  writeCount: number
}

const missingSites = ["declarationSpan", "responseSpan", "bindingSpan", "testSpan", "failSpan"] as const

type Site =
  | { role: "operation" | "execute" | "access" | "parameter" | "argument"; operation: Authentication["origin"] }
  | AssemblySite
  | WriteSite
  | { role: "application"; id: string; span: SourceSpan }
  | { role: "model"; declaration: OperationOrigin["model"] }
  | { role: "field"; declaration: FieldOrigin }
  | { role: "enumValue"; declaration: EnumValue }
  | { role: "currencyBinding"; binding: CurrencyBinding }
  | { role: "currencyProjection"; operation: OperationOrigin; amount: ApiUse; currency: ApiUse }
  | ({ role: "currencyUpdate"; operation: OperationOrigin } & CurrencyUpdate)
  | { role: "foreignKey"; from: FieldOrigin; to: FieldOrigin }
  | { role: "keyGroup"; group: KeyGroup; memberIndex?: number }
  | { role: "keyPredicate"; group: Extract<KeyGroup, { kind: "partialUnique" }> }
  | { role: "operation" | "execute" | "access" | "source" | "page" | "batch" | "bound" | "result"; operation: OperationOrigin }
  | { role: "recovery"; operation: OperationOrigin; recovery: "receipt" }
  | { role: "commandResult"; operation: OperationOrigin; result: NonNullable<Operation["result"]> }
  | FieldSite
  | { role: "groupStep"; operation: OperationOrigin; step: string; declaredError?: string }
  | { role: "onMissing"; operation: OperationOrigin; step: typeof missingSites[number]; declaredError: string }
  | { role: "createStep"; operation: OperationOrigin; step: string }
  | { role: "saveStep"; operation: OperationOrigin; step: string; declaredError?: string }
  | { role: "branch"; operation: OperationOrigin; source: string; tag: string; branch: VariantBranch }

type Verification = (ReturnType<typeof protection> & { invalidation?: Invalidation }) | { kind: "notReached" | "unavailable" }

/** 新查询可见追加的失效观察。续读沿用此前已交付的原页，失效事件不能改写当时的准入。 */
function verifiedPage<T>(reader: object, items: T[], offset: string | undefined, basis: unknown[], verified: Verification,
  events: Map<string, Invalidation>) {
  const invalidation = verified.kind === "verification" ? events.get(verified.verificationId) : undefined
  if (invalidation) {
    const current = { ...verified, invalidation }
    const part = page(reader, items, offset, [...basis, current])
    if (part) return { ...part, protection: current }
  }
  const part = page(reader, items, offset, [...basis, verified])
  if (part) return { ...part, protection: verified }
}
type ApiResult =
  | { kind: "gap"; reason: string }
  | (Page & Extract<ReturnType<typeof explain>, { kind: "explain" }> & {
      origin: OperationOrigin; protection: Verification
    })
  | { kind: "declaration"; membership: Membership; execution: { kind: "gap"; reason: string } }
  | (Page & { kind: "module"; module: Membership["group"]["module"]; sites: AssemblySite[] })
  | (Page & { kind: "sites"; sites: Site[] })
  | (Page & { kind: "model"; origin: OperationOrigin["model"]; fields: FieldOrigin[]; keyGroups: KeyGroup[];
      writeSites?: WriteSite[]
      writeCoverage?: { scope: "selected-operations"; siteCount: number; otherWriters: "unverified" }
      enumValues?: EnumValue[]; currencyBindings?: CurrencyBinding[]; systemSites?: FieldSite[]
      inputSites?: FieldSite[]; localSites?: FieldSite[]; orderSites?: FieldSite[]
      projectionSites?: FieldSite[]; aggregateSites?: FieldSite[]
      preconditionSites?: FieldSite[]; lockSites?: LockSite[]; resultSites?: FieldSite[]; protection: Verification })
  | (Page & Authentication & {
      kind: "operation"
      membership: Membership
      execution: { kind: "gap"; reason: string }
      protection: { kind: "gap"; reason: string }
    })
  | (Page & Operation & {
      kind: "operation"
      membership: Membership
      candidate?: Projection
      execution: ReturnType<typeof execution>
      protection: Verification
    })

/** 一份已获准读取的 ApiPlan 对应一个索引。无需加载业务代码或访问数据库。 */
export class ApiGraph {
  #sensitive = false
  readonly #verifiedBuild: boolean
  readonly #revision: string
  readonly #buildId: string
  readonly #maxRequestBytes: number
  readonly #assembly: ReturnType<typeof assembly>
  readonly #candidate?: ReturnType<typeof candidateIndex>
  readonly #views: VerifiedViews = new Map()
  readonly #consumer?: ReturnType<typeof consumerIndex>
  readonly #fields = new Map<string, FieldOrigin>()
  readonly #models = new Map<string, ModelEntry>()
  readonly #dependencies = new Map<string, ReturnType<typeof model>[]>()
  readonly #authentication = new Map<string, Authentication>()
  readonly #hasAuthenticationPages: boolean
  readonly #completeAuthentication: boolean
  readonly #hasAccessExceptions: boolean
  readonly #operations = new Map<string, Operation>()
  readonly #locks = new Map<string, LockSite[]>()
  readonly #deleteLocks: ReturnType<typeof deleteLockScope>
  readonly #positions = new Map<string, Site[]>()

  constructor(plan: unknown, candidateCheck?: unknown, consumer?: ConsumerEvidence) {
    const data = record(plan)
    this.#revision = text(data.revision)
    this.#buildId = text(data.buildId)
    this.#maxRequestBytes = count(data.maxRequestBytes)
    this.#assembly = assembly(data.assembly, (site, ...spans) => this.#bind(site, ...spans))
    const { application } = this.#assembly.context
    this.#bind({ role: "application", ...application }, application.span)
    // 装配中的声明共享身份空间。未选集合仍含操作声明，重复调用只登记一次服务定义。
    const identities = new Set<string>()
    function register(id: string) {
      if (!permanentId.test(id)) throw new Error("永久身份须为小写 UUIDv4")
      if (identities.has(id)) throw new Error("不同声明不能共用永久身份")
      identities.add(id)
    }
    register(application.id)
    for (const id of this.#assembly.modules.keys()) register(id)
    for (const id of this.#assembly.members.keys()) register(id)
    const byModule = new Map<string, Map<string, ReturnType<typeof model>>>()
    for (const [index, raw] of list(data.models).entries()) {
      const entry = model(record(raw), index)
      register(entry.origin.id)
      // 模型和写点只在装入时合并一次。分页读取不能反复扫描所有操作。
      const items = [...entry.fields.values(), ...entry.keyGroups, ...entry.currencyBindings]
      this.#models.set(entry.origin.id, { ...entry, items, writeCount: 0 })
      const { moduleId } = entry.origin
      if (!this.#assembly.modules.has(moduleId)) throw new Error("模型所属的包未出现在计划中")
      const models = byModule.get(moduleId) ?? new Map<string, ReturnType<typeof model>>()
      byModule.set(moduleId, models)
      if (models.has(entry.origin.name)) throw new Error("计划中的模型名称重复")
      models.set(entry.origin.name, entry)
      this.#bind({ role: "model", declaration: entry.origin }, entry.origin.span)
      for (const field of entry.fields.values()) {
        if (!field.system) register(field.id)
        if (field.sensitive) this.#sensitive = true
        this.#fields.set(field.id, field)
        this.#bind({ role: "field", declaration: field }, field.span, field.sensitive?.span)
        for (const member of entry.details.get(field.id)?.enumValues?.values() ?? []) {
          this.#bind({ role: "enumValue", declaration: member }, member.span)
        }
      }
      for (const binding of entry.currencyBindings) {
        this.#bind({ role: "currencyBinding", binding }, binding.span, binding.amount.span, binding.currency.span)
      }
      for (const group of entry.keyGroups) {
        this.#bind({ role: "keyGroup", group }, group.span)
        group.fields.forEach(({ field, span }, memberIndex) => {
          this.#bind({ role: "keyGroup", group, memberIndex }, field.span, span)
        })
        if (group.kind === "partialUnique") {
          const { span, fieldSpan, field } = group.predicate
          this.#bind({ role: "keyPredicate", group }, span, fieldSpan, field.span)
        }
      }
    }

    // 模型声明顺序任意。等全部入选模型登记后，再按所属模块解析每个外键角色。
    for (const entry of this.#models.values()) {
      const models = required(byModule.get(entry.origin.moduleId))
      for (const field of entry.fields.values()) {
        if (field.kind !== "reference") {
          if (field.references) throw new Error("只有外键可以引用目标模型")
          continue
        }
        if (!field.references) throw new Error("外键缺少同模块目标模型")
        const to = required(models.get(field.references)).key
        if (to.nullable || to.references) throw new Error("外键目标必须是本模块模型的非空主键")
        field.targetKey = { modelId: to.modelId, fieldId: to.id }
        this.#bind({ role: "foreignKey", from: field, to }, field.span, to.span)
      }
    }

    // 按应用选用顺序核对根操作，同组保持成员声明顺序。
    const selected = [...this.#assembly.members.values()].filter(m => m.group.selectedAt)
      .sort((a, b) => a.group.selectedAt!.start - b.group.selectedAt!.start)
    const operations = list(data.operations).map(record)
    // 短信登录没有模型列，也必须排除普通轨迹、候选和迁移证据。
    const hasAuthentication = operations.some(op => record(op.action).kind === "authentication")
    if (hasAuthentication) this.#sensitive = true
    this.#hasAuthenticationPages = hasAuthentication && operations.some(op => {
      const action = record(op.action)
      return action.kind === "query" && !("protectedInputs" in action)
    })
    for (const [index, data] of operations.entries()) {
      if (record(data.action).kind === "authentication") {
        const module = required(this.#assembly.modules.get(text(data.moduleId)))
        if (module.owner.id === application.id || module.owner.id === this.#assembly.context.project.id) {
          throw new Error("认证操作须由应用选用的模块声明")
        }
        const auth = authentication(data, this.#fields, module.owner.manifest)
        const op = auth.origin
        checkSelection(selected[index], op)
        this.#authentication.set(op.id, auth)
        this.#bind({ role: "operation", operation: op }, op.span)
        this.#bind({ role: "execute", operation: op }, op.execute)
        this.#bind({ role: "access", operation: op }, op.accessSpan)
        this.#bind({ role: "parameter", operation: op }, op.parameterSpan)
        this.#bind({ role: "argument", operation: op }, op.inputSpan)
        for (const use of auth.uses) {
          const site: FieldSite = { role: "authentication", operation: op, use }
          const field = use.field
          if (field) {
            const owner = required(this.#models.get(field.modelId))
            required(owner.details.get(field.id)).items.push(site)
          }
          this.#bind(site, use.span, use.sourceSpan, use.inputConstraint?.span, field?.span, field?.sensitive?.span)
        }
        continue
      }
      const calls = serviceCalls(data.serviceCalls)
      // 授权和执行记录仍属于根操作，模型由实际读写它的包提供。
      const modelModuleId = calls.at(-1)?.moduleId ?? text(data.moduleId)
      const models = required(byModule.get(modelModuleId))
      const updates: CurrencyUpdate[] = []
      const entry: Operation = operation(data, models, calls, updates)
      const op = entry.origin
      checkSelection(selected[index], op)
      if ("access" in data) {
        if (entry.lock || op.kind === "collectionSave") throw new Error("带参数锁的命令暂不支持访问例外")
        const owner = required(this.#assembly.modules.get(op.moduleId)).owner
        op.access = rootAccess(data.access, op, owner.manifest, calls[0]?.call ?? op.execute)
        this.#bind({ role: "access", operation: op }, op.access.span)
      }
      if (this.#operations.has(op.id)) throw new Error("计划中的操作身份重复")
      if (calls.length) {
        if (entry.paging) throw new Error("分页须由根操作直接执行")
        if (entry.variant) throw new Error("互斥命令不支持服务转调")
        if (entry.bounded && entry.bounded.bound.kind !== "keySet") throw new Error("服务转调只支持按主键集合读取")
        if (entry.uses.some(use => use.nulls)) throw new Error("服务转调不支持可空排序")
        if (entry.result) throw new Error("服务转调的命令不支持返回结果")
        entry.serviceCalls = calls
        this.#assembly.registerCalls(op, calls)
      }
      this.#operations.set(op.id, entry)
      const base = required(models.get(op.model.name))
      const relation = this.#hasAuthenticationPages ? entry.uses.find(use => use.role === "read" && use.join)?.join : undefined
      if (this.#hasAuthenticationPages) {
        if (op.kind !== "query" || calls.length ||
          (!relation && !entry.uses.some(use => use.role === "filter")) || entry.uses.some(use => use.protectedInput) ||
          [...base.fields.values()].some(field => field.sensitive)) {
          throw new Error("认证集合只能同时选用独立普通分页，须使用本模块未受保护的模型")
        }
        if (op.access || relation) {
          const group = required(selected[index]).group
          if (selected.some(site => site.group === group && site.member.id !== op.id)) {
            throw new Error("关联分页或声明访问例外时，分页集合仅支持一个根操作")
          }
        }
        if (op.access) {
          const end = op.access.span.end
          if (relation || entry.uses.some(use => use.role === "filter" &&
            (end >= use.span.start || use.inputAlias && end >= use.inputAlias.span.start))) {
            throw new Error("访问例外仅支持本表分页，须在输入别名和筛选之前声明")
          }
        }
      }
      if (this.#sensitive && op.kind === "command" && entry.batch) {
        if (calls.length || entry.batch.recovery !== null || entry.result || entry.uses.some(isPrecondition)) {
          throw new Error("受保护更新仅支持无回执、无结果、无额外守卫的直接根命令")
        }
        checkBatchSites(op.span, op.execute, entry.batch, entry.uses)
      } else if (relation) {
        // 两端只标明同一条路径的用途。分别可见的行范围不能拼成一次授权。
        const parent = required(this.#models.get(relation.to.modelId))
        const order = entry.uses.filter(use => use.role === "order")
        if (parent.origin.id === base.origin.id || [...parent.fields.values()].some(field => field.sensitive) ||
          entry.uses.some(use => use.exists || use.field.kind === "decimal" || use.field.kind === "currency" ||
            use.join && (use.join.from !== relation.from || use.join.to !== relation.to)) ||
          order.length > 2 || order.length === 2 && !order[0]?.join) {
          throw new Error("关联分页须沿同一外键角色访问独立普通目标，可先按目标列排序，再按本表主键收尾")
        }
      } else if (this.#sensitive) {
        const bound = entry.bounded?.bound
        const order = entry.uses.filter(use => use.role === "order")
        const limited = bound?.kind === "limit" && bound.limit >= 1 && bound.limit <= 100
        const exactPage = op.kind === "query" && (this.#hasAuthenticationPages || entry.uses.some(use => use.protectedInput)) &&
          entry.uses.every(use => !use.join && !use.exists)
        if (calls.length || !(limited || exactPage) ||
          order.length !== 1 || order[0]?.field !== base.key) {
          throw new Error("受保护计划只支持直接根更新或按本表主键排序的限量、精确分页根查询")
        }
      }
      // 声明只定位承诺来源，不能证明已受理、已提交或能够恢复。
      const create = "creation" in entry ? entry.creation : undefined
      if (create || entry.batch?.recovery === "receipt") {
        const receipt = create?.recoverySpan ?? entry.batch?.recoverySpan
        if (!receipt) throw new Error("回执命令缺少 recovery 声明位置")
        moduleFile(required(this.#assembly.modules.get(op.moduleId)).owner.manifest, receipt.file)
        const input = create?.parent.span ?? required(entry.batch).span
        const access = op.access?.span
        if (calls.length || !ordered(op.span, receipt, input, op.execute) ||
          receipt.start === op.span.end || receipt.end === input.start || receipt.end - receipt.start < '"receipt"'.length ||
          access && access.start < receipt.end && receipt.start < access.end) {
          throw new Error("回执须定位到根操作声明与写入链之间的独立字符串字面量")
        }
        if (!create) checkBatchSites(receipt, op.execute, required(entry.batch), entry.uses)
        this.#bind({ role: "recovery", operation: op, recovery: "receipt" }, receipt)
      }
      const dependencies = new Set([base])
      for (const use of entry.uses) dependencies.add(required(models.get(use.field.model)))
      if (entry.batch || entry.variant || op.kind === "create") {
        for (const owner of [...dependencies]) {
          for (const field of owner.fields.values()) {
            if (field.references) dependencies.add(required(models.get(field.references)))
          }
        }
      }
      this.#dependencies.set(op.id, [...dependencies])
      this.#bind({ role: "operation", operation: op }, op.span)
      this.#bind({ role: "execute", operation: op }, op.execute)
      this.#bind({ role: "source", operation: op }, op.model.span)
      if (entry.paging) this.#bind({ role: "page", operation: op }, entry.paging.span)
      if (entry.batch) this.#bind({ role: "batch", operation: op }, entry.batch.span)
      if (entry.lock) {
        const lock = entry.lock
        const service = calls[0]
        this.#assembly.checkLockProvider(op, lock, service)
        const sites = this.#locks.get(lock.id) ?? []
        const prior = sites[0]?.lock
        if (prior && (prior.moduleId !== lock.moduleId || prior.name !== lock.name || prior.keyName !== lock.keyName ||
          prior.key.field.id !== lock.key.field.id || spanKey(prior.key.span) !== spanKey(lock.key.span) ||
          spanKey(prior.declarationSpan) !== spanKey(lock.declarationSpan))) {
          throw new Error("同一锁身份指向多个声明")
        }
        const site: LockSite = { role: "lockCandidate", operation: op, lock, ...(service && { service }) }
        sites.push(site)
        this.#locks.set(lock.id, sites)
        // 两个外键可指向同一主键。只登记这次映射使用的角色，不增加删除匹配列。
        for (const { field } of [lock.foreignKey, lock.key]) {
          const owner = required(this.#models.get(field.modelId))
          required(owner.details.get(field.id)).items.push(site)
        }
        this.#bind(site, op.span, lock.declarationSpan, lock.key.span, lock.key.field.span,
          lock.foreignKey.span, lock.foreignKey.field.span, lock.callSpan, "itemsSpan" in lock ? lock.itemsSpan : undefined,
          lock.input.span, "sourceSpan" in lock.input ? lock.input.sourceSpan : undefined,
          lock.lockedSpan, entry.batch?.span, op.execute,
          "save" in entry ? entry.save.delete.execute : undefined,
          service?.call, service?.argument, service?.declaration, service?.parameter,
          service?.lock?.argument, service?.lock?.parameter, service?.lock?.typeSpan)
      }
      const readBack = entry.result?.order === "keyAsc" ? entry.result.readBack : undefined
      if (entry.result) {
        const { result } = entry
        this.#bind({ role: "commandResult", operation: op, result }, result.span, result.returnSpan,
          readBack?.inputKeySpan, readBack?.keySpan, readBack?.execute)
      }
      const bounded = entry.bounded
      const unique = bounded && "group" in bounded.bound ? bounded.bound : undefined
      if (bounded) {
        const bound = bounded.bound
        if ("group" in bound) {
          this.#bind({ role: "bound", operation: op }, bound.whereSpan, bound.group.span, bound.rowKey.span,
            bound.kind === "uniqueSet" ? bound.itemsSpan : undefined)
        } else this.#bind({ role: "bound", operation: op }, bound.span)
        this.#bind({ role: "result", operation: op }, bounded.resultSpan)
      }
      const collection = "collection" in entry ? entry.collection : undefined
      const save = "save" in entry ? entry.save : undefined
      if (save) {
        entry.systemWrites = systemWrites(base.system, "insert", op.execute)
        this.#bind({ role: "source", operation: op }, required(this.#models.get(save.relation.parentModelId)).origin.span)
        this.#bind({ role: "execute", operation: op }, save.one, save.list, save.delete.execute)
        this.#bind({ role: "bound", operation: op }, save.group.span)
        for (const step of ["versionInput", "items", "target", "clear"] as const) {
          this.#bind({ role: "saveStep", operation: op, step }, save[step].span)
        }
        for (const step of ["wanted", "existing", "remove", "add"] as const) {
          this.#bind({ role: "saveStep", operation: op, step }, save[step])
        }
        for (const step of ["invalid", "stale", "unchanged"] as const) {
          const error = save[step]
          this.#bind({ role: "saveStep", operation: op, step, declaredError: error.code },
            error.declarationSpan, error.testSpan, error.failSpan)
        }
        for (const step of ["delete", "insert"] as const) {
          const write = save[step]
          this.#bind({ role: "saveStep", operation: op, step }, write.testSpan, write.span, write.execute)
        }
      }
      if (collection) {
        this.#bind({ role: "execute", operation: op }, collection.one)
        this.#bind({ role: "bound", operation: op }, collection.group.span)
        this.#bind({ role: "result", operation: op }, collection.scopeSpan, collection.resultSpan)
      }
      const missing = bounded?.onMissing ?? collection?.onMissing
      if (missing) {
        for (const step of missingSites) {
          this.#bind({ role: "onMissing", operation: op, step, declaredError: missing.code }, missing[step])
        }
      }
      if (create) {
        const child = required(this.#models.get(create.child.model.id))
        entry.systemWrites = [
          ...systemWrites(base.system, "insertParent", create.parent.execute),
          ...systemWrites(child.system, "insertChild", create.child.execute),
        ]
        this.#bind({ role: "source", operation: op }, create.child.model.span)
        this.#bind({ role: "createStep", operation: op, step: "parent" }, create.parent.span, create.parent.execute)
        this.#bind({ role: "createStep", operation: op, step: "child" }, create.child.span, create.child.execute)
        for (const [step, span] of Object.entries(create.sites)) {
          this.#bind({ role: "createStep", operation: op, step }, span)
        }
      } else if (entry.variant) {
        const { source, tag, span, tagSpan, branches } = entry.variant
        entry.systemWrites = []
        for (const branch of branches) {
          this.#bind({ role: "branch", operation: op, source, tag, branch },
            span, tagSpan, op.execute, branch.span, branch.execute, branch.batch.span)
          for (const write of systemWrites(base.system, "update", branch.execute)) {
            entry.systemWrites.push({ ...write, branchIndex: branch.index })
          }
        }
      } else if (op.kind === "command") {
        entry.systemWrites = systemWrites(base.system, "update", op.execute)
      }
      // 同一模型的系统列共用声明位置。按字段身份查时只返回该列相关的使用和维护位置。
      for (const write of entry.systemWrites ?? []) {
        const site: FieldSite = { role: "systemWrite", operation: op, write }
        const owner = required(this.#models.get(write.field.modelId))
        required(owner.details.get(write.field.id)).items.push(site)
        this.#bind(site, write.field.span, write.execute)
      }
      const group = "grouped" in entry ? entry.grouped : undefined
      const totals = "aggregate" in entry ? entry.aggregate : "total" in entry ? entry.total : undefined
      if (totals) {
        if (calls.length) throw new Error("合计查询不能通过服务转调")
        this.#bind({ role: "groupStep", operation: op, step: "where" }, totals.whereSpan)
        this.#bind({ role: "groupStep", operation: op, step: "count" }, totals.count.span)
        if ("groupSpan" in totals) {
          this.#bind({ role: "groupStep", operation: op, step: "groupBy" }, totals.groupSpan)
          this.#bind({ role: "bound", operation: op }, totals.limitSpan)
        }
        this.#bind({ role: "result", operation: op }, totals.resultSpan)
      }
      if (group) {
        const { child, aggregate, preview, sites } = group
        this.#bind({ role: "source", operation: op }, child.span)
        this.#bind({ role: "groupStep", operation: op, step: "aggregate" }, aggregate.span)
        this.#bind({ role: "groupStep", operation: op, step: "preview" }, preview.span)
        for (const [step, span] of Object.entries(sites)) {
          this.#bind({ role: "groupStep", operation: op, step,
            ...(step === "fail" && { declaredError: group.missingError }) }, span)
        }
      }
      // 原样传参时，每次调用都能反查输入最终用于筛选、版本匹配还是赋值。
      const inputs = calls.flatMap(service => [service.call, service.argument, service.parameter])
      const execute = bounded || entry.batch || totals || op.kind === "query" ? op.execute : undefined
      let conditionIndex = 0
      for (const use of entry.uses) {
        // 可空外键只作为展示路径的起点，不能把它本身当作投影、条件或写入列。
        if (use.field.kind === "reference" && use.field.nullable) {
          throw new Error("可空外键当前只支持通过 Field.via 关联展示")
        }
        if ((op.kind === "query" || op.kind === "boundedQuery") && (!use.join || relation) &&
          (use.role === "read" || use.role === "masked")) checkProjectionEnd(use)
        const result = use.resultName ? entry.result : undefined
        if (use.role === "filter" && !result) use.conditionIndex = conditionIndex++
        const site: FieldSite = { role: "use", operation: op, use }
        const branch = use.branchIndex === undefined ? undefined : entry.variant?.branches[use.branchIndex]
        const sorted = use.role === "order" && (op.kind === "query" || op.kind === "boundedQuery" || totals)
        const via = (relation || use.join?.projection) ? use.join : undefined
        const aggregated = totals && use.role === "aggregate"
        const pageRead = this.#hasAuthenticationPages && use.role === "read"
        if (pageRead || entry.batch || create || use.masked || collection || save || via || aggregated || use.field.system ||
          use.role === "filter" || sorted || use.inputConstraint || use.input?.sourceSpan || branch || result) {
          if (use.role === "read") use.permission = "read"
          if (aggregated) use.permission = "aggregate"
          // 目标列可能就是关联主键。一次投影对同一字段只登记一次。
          const fields = via ? new Set([via.from, via.to, use.field]) : [use.field]
          for (const field of fields) {
            const owner = required(this.#models.get(field.modelId))
            required(owner.details.get(field.id)).items.push(site)
          }
        }
        // 条件按声明键序编号。判空是最后一项，没有请求参数。
        const proof = use.role === "filter" ? unique : undefined
        const member = use.conditionIndex === undefined ? undefined : proof?.group.fields[use.conditionIndex]
        const predicate = proof?.group.kind === "partialUnique" && use.operator === "isNull" ? proof.group.predicate : undefined
        // 版本属于父对象的投影，依据却是子表的范围外键。成员从另一条读取链返回。
        const scope = collection && (use.role === "collectionVersion" || use.field.modelId === collection.relation.parentModelId)
        const pair = collection?.group ?? save?.group
        const groupColumn = pair?.fields.find(column => column.field === use.field)
        this.#bind(site, use.span, use.field.span, use.field.sensitive?.span, use.masked?.span, use.masked?.ruleSpan,
          use.protectedInput?.span, use.protectedInput?.sourceSpan, use.reference, use.input?.span,
          use.input?.sourceSpan, use.inputAlias?.span, use.inputAlias?.sourceSpan,
          use.inputConstraint?.sourceSpan, use.inputConstraint?.span,
          proof?.whereSpan, proof?.group.span, member?.span, proof?.kind === "uniqueSet" ? proof.itemsSpan : undefined,
          predicate?.span, predicate?.fieldSpan,
          groupColumn?.span, groupColumn && pair?.span,
          scope ? collection.one : collection && op.execute,
          scope ? collection.scopeSpan : collection?.resultSpan,
          scope ? collection.onMissing.responseSpan : collection?.itemsSpan,
          scope ? collection.onMissing.bindingSpan : collection?.itemsBindingSpan,
          use.join?.from.span, use.join?.to.span, use.keySource?.span,
          use.exists?.span, use.exists && use.role === "join" ? models.get(use.field.model)?.origin.span : undefined,
          op.kind === "query" ? entry.paging?.span : undefined,
          execute, bounded?.resultSpan, entry.batch?.span, result?.span, result?.returnSpan,
          result && readBack?.execute, result && create?.parent.execute,
          branch?.span, branch?.execute, branch?.batch.span,
          bounded?.bound.kind === "limit" && use.role === "order" ? bounded.bound.span : undefined,
          ...(use.input ? inputs : []),
          use.insert === "insertParent" ? create?.parent.execute : use.insert === "insertChild" ? create?.child.execute : undefined,
          ...(group ? consumers(group, use) : []), ...(totals ? aggregateConsumers(totals, use) : []),
          ...(save ? saveConsumers(save, use) : []))
      }
      if (op.kind === "command" || entry.variant) {
        for (const update of updates) {
          const { binding, amountWrite, currencyWrite } = update
          const index = amountWrite?.branchIndex ?? currencyWrite?.branchIndex
          const branch = index === undefined ? undefined : entry.variant?.branches[index]
          this.#bind({ role: "currencyUpdate", operation: op, ...update }, binding.span,
            binding.amount.span, binding.currency.span, amountWrite?.span, amountWrite?.input?.span,
            currencyWrite?.span, currencyWrite?.input?.span, branch?.batch.span ?? entry.batch?.span, branch?.execute ?? op.execute)
        }
        continue
      }
      for (const { amount, currencies, span } of currencyProjections(entry.uses)) {
        amount.currencyPaths = currencies.map(currency => currency.path)
        for (const currency of currencies) {
          this.#bind({ role: "currencyProjection", operation: op, amount, currency }, span,
            amount.field.span, amount.span, amount.reference, currency.field.span, currency.span, currency.reference,
            amount.join?.from.span)
        }
      }
    }
    if (selected.length !== operations.length) throw new Error("已选用的操作缺少执行计划")
    this.#completeAuthentication = false
    if (hasAuthentication) {
      try {
        checkAuthenticationGroups(selected, this.#authentication, this.#fields.values(), this.#hasAuthenticationPages)
        this.#completeAuthentication = true
      } catch (error) {
        // 单独编写的认证声明仍能定位。缺项时所有观察入口均停止，分页合选须在装入时拒绝。
        if (this.#hasAuthenticationPages) throw error
      }
    }
    const serviceNames = new Set<string>()
    for (const [id, sites] of this.#assembly.callers) {
      register(id)
      const { moduleId, name } = sites[0]!.service
      const qualified = moduleId + "\0" + name
      if (serviceNames.has(qualified)) throw new Error("同一模块的同名服务不能指向不同身份")
      serviceNames.add(qualified)
    }
    const lockNames = new Set<string>()
    for (const [id, sites] of this.#locks) {
      register(id)
      const { moduleId, name } = sites[0]!.lock
      const qualified = moduleId + "\0" + name
      if (lockNames.has(qualified)) throw new Error("同一模块的同名锁不能指向不同身份")
      lockNames.add(qualified)
    }
    checkCollectionCapacities(this.#operations.values())
    const writes = selectedWrites(this.#operations.values())
    this.#deleteLocks = deleteLockScope(writes)
    for (const site of writes) {
      const target = required(this.#models.get(site.model.id))
      target.items.push(site)
      target.writeCount++
      const calls = site.serviceCalls?.flatMap(call => [call.declaration, call.call]) ?? []
      this.#bind(site, site.model.span, site.operation.span, site.span, site.execute, site.branch?.span, ...calls)
    }
    if (this.#sensitive) {
      checkSensitiveSites(this.#assembly, this.#models.values(), this.#operations.values(), this.#authentication.values())
      if (candidateCheck !== undefined) throw new Error("受保护计划不支持客户端候选")
    }
    this.#hasAccessExceptions = operations.some(op => "access" in op)
    // 按编译器原字段顺序置空 buildId。执行记录只含原列，无法独立证明投影名和位置。
    this.#verifiedBuild = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" }))
      .digest("hex") === this.#buildId
    if ((this.#sensitive || this.#hasAccessExceptions) && !this.#verifiedBuild) {
      throw new Error(this.#sensitive ? "受保护计划与原构建标识不符" : "访问例外与原构建标识不符")
    }
    if (candidateCheck !== undefined) {
      const checked = candidateIndex(data, candidateCheck, application.id, this.#operations, this.#models)
      if (!this.#verifiedBuild) throw new Error("候选关联的计划与原构建标识不符")
      this.#candidate = checked
    }
    if (consumer !== undefined) {
      if (!this.#candidate) throw new Error("关联消费源码需要同版候选核对记录")
      this.#consumer = consumerIndex(consumer, this.#buildId, this.#candidate, this.#operations, this.#views, this)
    }
    if (this.#verifiedBuild && !this.#candidate) {
      sourcePlans.set(this, {
        revision: this.#revision, buildId: this.#buildId, operations: this.#operations,
        moduleAt: span => {
          const sites = this.#positions.get(spanKey(span))?.filter(s => s.role === "import")
          return sites?.length === 1 ? sites[0] : undefined
        },
      })
    }
  }

  /** 主键集缓存只按当前宿主票据取证，不改变普通读取的语句要求。 */
  bindCacheObservation(scope: CacheScope, bind: BindCacheObservation) {
    if (!this.#verifiedBuild || this.#sensitive || this.#hasAccessExceptions) return
    const query = this.#operations.get(scope.operationId)
    if (!query) return
    return cacheReader(scope, this.#assembly.context.application.id, this.#buildId, query, bind)
  }

  /** 只核同版受控更新的本次审计。查证回执不能代替一次执行尝试。 */
  bindAuditObservation(scope: AuditScope, bind: BindAuditObservation) {
    if (!this.#verifiedBuild || this.#sensitive || this.#hasAccessExceptions) return
    const update = this.#operations.get(scope.operationId)
    if (!update) return
    return auditReader(scope, this.#assembly.context.application.id, this.#buildId, update, bind)
  }

  /** 独立核对同一受信分页调用。多根静态反查与普通轨迹入口不扩大。 */
  bindPageObservation(scope: PageScope, bind: BindPageObservation) {
    if (!this.#hasAuthenticationPages || this.#operations.size !== 1) return
    const page = this.#operations.get(scope.operationId)
    if (!page || page.uses.some(use => use.join)) return
    return pageReader(scope, this.#assembly.context.application.id, this.#buildId, page,
      required(this.#dependencies.get(scope.operationId)), [...this.#authentication.keys()], {}, bind)
  }

  /** 关联分页只接受同一次请求、同一外键角色下逐路径核实的范围对。 */
  bindRelatedPageObservation(scope: PageScope, bind: BindRelatedPageObservation) {
    if (!this.#hasAuthenticationPages || this.#operations.size !== 1) return
    const page = this.#operations.get(scope.operationId)
    const join = page?.uses.find(use => use.role === "read" && use.join)?.join
    if (!page || !join) return
    const relation = { foreignKeyId: join.from.id, parentModelId: join.to.modelId,
      parentKeyId: join.to.id, nullable: join.from.nullable }
    return pageReader(scope, this.#assembly.context.application.id, this.#buildId, page,
      required(this.#dependencies.get(scope.operationId)), [...this.#authentication.keys()], relation, bind)
  }

  /** 受控存储单独核对同组双根。普通执行、准入和候选均不借用这份观察。 */
  bindStoreObservation(scope: StoreScope & { purpose: "contentRotation" }, bind: BindStoreObservation): RotationReader | undefined
  bindStoreObservation(scope: StoreScope & { purpose: "lookupRotation" }, bind: BindStoreObservation): LookupReader | undefined
  bindStoreObservation(scope: StoreScope & { purpose?: never }, bind: BindStoreObservation): StoreReader | undefined
  bindStoreObservation(scope: StoreScope, bind: BindStoreObservation) {
    if (!this.#sensitive || this.#hasAccessExceptions || this.#authentication.size ||
      this.#models.size !== 1 || this.#operations.size !== 2) return
    const roots = [...this.#operations.values()]
    const groups = new Set(roots.map(r => this.#assembly.members.get(r.origin.id)?.group))
    if (groups.size !== 1) return
    return storeReader(scope, this.#assembly.context.application.id, this.#buildId,
      required(this.#models.values().next().value), roots, bind)
  }

  /** 仅供独立获准的认证宿主使用。普通查询、回执和工具没有尝试核对资格。 */
  bindPasswordAttempt(scope: PasswordScope, bind: BindPasswordAttempt) {
    if (!this.#completeAuthentication) return
    return passwordReader(scope, this.#assembly.context.application.id, this.#buildId,
      this.#authentication.get(scope.operationId), bind)
  }

  /** 同一口令根的独立汇总观察。只返回库存与采样，不能用作单次裁决。 */
  bindPasswordBatch(scope: PasswordScope, bind: BindPasswordBatch) {
    if (!this.#completeAuthentication) return
    return passwordBatchReader(scope, this.#assembly.context.application.id, this.#buildId,
      this.#authentication.get(scope.operationId), bind)
  }

  /** 原登录只定位来源。服务提交、交付判定、设备接管各自取证。 */
  bindLoginSession(scope: LoginSessionScope, bind: BindLoginSession) {
    if (!this.#completeAuthentication) return
    return loginSessionReader(scope, this.#assembly.context.application.id, this.#buildId,
      this.#authentication.get(scope.operationId), bind)
  }

  /** 两个短信根只在同版选用的完整认证集合内提供匿名阶段观察。 */
  bindSmsAttempt(scope: SmsScope, bind: BindSmsAttempt) {
    if (!this.#completeAuthentication) return
    return smsReader(scope, this.#assembly.context.application.id, this.#buildId,
      this.#authentication.get(scope.operationId), bind)
  }

  bindSmsDelivery(scope: SmsDeliveryScope, bind: BindSmsDelivery) {
    if (!this.#completeAuthentication) return
    return deliveryReader(scope, this.#assembly.context.application.id, this.#buildId,
      this.#authentication.get(scope.operationId), bind)
  }

  /** 受信宿主核对原件与可选的安装材料，仅用于逐项反查，不能用于调用或工具授权。 */
  static bindReceiptCandidate(plan: string, scope: string, candidate: string, authority: ReceiptAuthority,
    installation?: ReceiptInstallation) {
    try {
      const data = original(plan)
      const approval = original(scope)
      const contract = original(candidate)
      const keys = ["providerApplicationId", "consumerProjectId", "target", "buildId", "operations"]
      only(approval, keys)
      only(contract, [...keys, "candidateId", "formatVersion", "maxRequestBytes", "maxResponseBytes"])
      const graph = new ApiGraph(data)
      if (!graph.#verifiedBuild || graph.#sensitive || graph.#hasAccessExceptions) return
      const projected = projectCandidate(data, approval, contract, graph.#assembly.context.application.id,
        graph.#operations, graph.#models, true)
      if (!completeCandidateGroups(graph.#assembly.members, projected)) return
      return receiptReader(projected, graph.#buildId, graph.#operations, authority, installation, consumer => {
        const result = checkInstallation(consumer, graph.#buildId, projected, graph.#operations)
        return result.kind === "installation" && result.checked.kind === "matched"
      })
    } catch {
      // 不向调用方转交宿主异常或原件内容。
      return
    }
  }

  #hasShowEvidence() {
    return this.#verifiedBuild && this.#candidate && this.#consumer &&
      completeCandidateGroups(this.#assembly.members, this.#candidate)
  }

  /** 受信宿主独立核准当前安装和操作。仅交付首显生成位置与源码位置，不证明运行或显示。 */
  bindShowGenerated(graph: SourceGraph, files: ShowFiles, current: CurrentShow) {
    if (!this.#hasShowEvidence()) return
    return showGenerated(graph, this, files, current)
  }

  /** 宿主先按读者和用途选定引用。工具不能提交路径、授权或自行选择另一份安装。 */
  bindShowQuery(graph: SourceGraph, files: ShowFiles, current: CurrentShowQuery) {
    return bindShowQuery(current, approved =>
      this.#hasShowEvidence() ? showBatch(graph, this, files, approved) : undefined)
  }

  /** 仅由受信宿主绑定。工具只接收本次读取函数，不能自行提供授权或取得工程索引。 */
  bindVisibleOperation<P extends ViewPurpose>(name: string, purpose: P, authorize: AuthorizeView) {
    return bindView(this.#views.get(name), this.#candidate, this.#buildId, purpose, authorize)
  }

  #bind(site: Site, ...spans: (SourceSpan | undefined)[]) {
    // 同一条关系的两个端点可能重合，两个独立使用点不能相互去重。
    const keys = new Set<string>()
    for (const span of spans) if (span) keys.add(spanKey(span))
    for (const key of keys) {
      const sites = this.#positions.get(key)
      if (sites) sites.push(site)
      else this.#positions.set(key, [site])
    }
  }

  #matchesDiff(previous: ApiGraph, report: Record<string, unknown>, evidence?: SwitchEvidence | MigrationEvidence) {
    return report.previousBuildId === previous.#buildId && report.buildId === this.#buildId &&
      (evidence === undefined || previous.#verifiedBuild && this.#verifiedBuild)
  }

  traceSwitch(previous: ApiGraph, diff: unknown, changeIndex: number, evidence?: SwitchEvidence) {
    if (this.#sensitive || previous.#sensitive) return { kind: "gap", reason: "sensitive-static-only" } as const
    const report = record(diff)
    if (!this.#matchesDiff(previous, report, evidence)) {
      return { kind: "gap", reason: "build-mismatch" } as const
    }
    const migration = record(report.migration)
    const changes = list(report.changes)
    const { project, application } = this.#assembly.context
    if (!changes[count(changeIndex)] || migration.structureChanged !== false || list(migration.proposals).length ||
      text(migration.previousStructureDigest) !== text(migration.targetStructureDigest) ||
      project.id !== previous.#assembly.context.project.id || application.id !== previous.#assembly.context.application.id) {
      return { kind: "gap", reason: "switch-not-found" } as const
    }
    const { sites, source, target } = switchSites(changes, previous.#operations, this.#operations)
    const model = required(this.#models.get(source.modelId))
    const columns = [...model.fields.values()].filter(f => !f.system)
    if (!isDeepStrictEqual(previous.#fields, this.#fields) || columns.at(-1)?.id !== target.id ||
      model.keyGroups.some(group => group.fields.some(({ field }) => field === target || field.id === source.id) ||
        group.kind === "partialUnique" && [source.id, target.id].includes(group.predicate.field.id))) {
      throw new Error("切换须保留两版字段声明，复制列不能参与键、索引或唯一条件")
    }
    const site = sites[changeIndex]!
    return {
      kind: "switch" as const, changeIndex, status: text(migration.status), blockers: list(migration.blockers).map(text),
      aspect: site.aspect, before: { buildId: previous.#buildId, ...site.before }, after: { buildId: this.#buildId, ...site.after },
      ...switchEvidence(report, application.id, source, target, evidence),
      usage: "unknown" as const, retirement: "unknown" as const, recoveryPoint: "unknown" as const,
    }
  }

  // changeIndex 只在这一份编译器差异内有效。提议未证明核验、执行或恢复。
  traceMigration(previous: ApiGraph, diff: unknown, changeIndex: number, offset?: string, evidence?: MigrationEvidence) {
    if (this.#sensitive || previous.#sensitive) return { kind: "gap", reason: "sensitive-static-only" } as const
    const report = record(diff)
    if (!this.#matchesDiff(previous, report, evidence)) {
      return { kind: "gap", reason: "build-mismatch" } as const
    }
    const migration = record(report.migration)
    const raw = list(report.changes)[count(changeIndex)]
    let proposal: Record<string, unknown> | undefined
    for (const item of list(migration.proposals)) {
      const entry = record(item)
      if (count(entry.changeIndex) !== changeIndex) continue
      if (proposal) throw new Error("同一差异的迁移提议重复")
      proposal = entry
    }
    if (!proposal) return { kind: "gap", reason: "proposal-not-found" } as const
    if (!raw) throw new Error("迁移提议未指向本报告中的差异")
    const change = record(raw)
    const id = text(change.id)
    const entity = change.entity
    if (entity !== "model" && entity !== "field") throw new Error("迁移提议须对应模型或字段")
    const before = previous.#migrationSite(entity, id, change.beforeSpan, proposal.before)
    const after = this.#migrationSite(entity, id, change.afterSpan, proposal.after)
    if (!before.declaration && !after.declaration) throw new Error("两版均未找到迁移声明")

    // 编译器给出前后两版影响的并集。按根操作核对装配，不把一侧的使用推给另一侧。
    const ids = list(change.operationIds).map(text)
    if (new Set(ids).size !== ids.length) throw new Error("受影响操作身份重复")
    if (ids.some(id => !previous.#operations.has(id) && !this.#operations.has(id))) {
      throw new Error("受影响操作在两版装配中均不存在")
    }
    const basis = record(migration.basis)
    const expansion = proposal.kind === "newInTarget" && entity === "field" && change.aspect === "presence" &&
      !before.declaration && before.reason === "not-in-selected-plan" && after.declaration && before.applicationId === after.applicationId &&
      before.projectId === after.projectId
    const indexChange = proposal.kind === "indexesChanged"
    const index = indexChange && entity === "model" && change.aspect === "indexes" &&
      before.applicationId === after.applicationId && before.projectId === after.projectId &&
      before.declaration && after.declaration && isDeepStrictEqual(proposal.before, proposal.after) &&
      proposal.requiresRule === false && proposal.conflictingId === null &&
      list(report.changes).length === 1 && list(migration.proposals).length === 1
      ? this.#indexAddition(previous, id, change) : undefined
    const observed = migrationEvidence(report, {
      indexChange, index,
      applicationId: after.applicationId, previousFields: previous.#fields, fields: this.#fields,
      ...(expansion && { target: this.#fields.get(id)! }),
    }, evidence)
    const basisKey: unknown[] = [readerKey(previous), "migration", report, changeIndex, observed]
    if ("batch" in observed && observed.batch && observed.batch !== "unknown") basisKey.push(digest(evidence?.batch))
    const part = page(this, ids, offset, basisKey)
    if (!part) return { kind: "gap", reason: "stale-offset" } as const
    const operations = part.items.map(operationId => ({
      operationId, before: previous.#selectedOperation(operationId), after: this.#selectedOperation(operationId),
    }))
    return {
      kind: "migration" as const, changeIndex, entity, id, aspect: text(change.aspect),
      proposal: text(proposal.kind), status: text(migration.status), blockers: list(migration.blockers).map(text),
      conflictingId: proposal.conflictingId === null ? null : text(proposal.conflictingId),
      before, after, operations, ...part.next,
      ...(basis.verificationId != null && { referencedVerificationId: text(basis.verificationId) }),
      ...observed, recoveryPoint: "unknown" as const,
    }
  }

  #indexAddition(previous: ApiGraph, id: string, change: Record<string, unknown>) {
    const old = required(previous.#models.get(id))
    const model = required(this.#models.get(id))
    const group = model.keyGroups.at(-1)
    if (group?.kind !== "index" || group.fields.length !== 1 ||
      !isDeepStrictEqual(old.keyGroups, model.keyGroups.slice(0, -1)) ||
      !isDeepStrictEqual(old.origin, model.origin) || !isDeepStrictEqual(previous.#fields, this.#fields)) return
    const member = group.fields[0]!
    const field = member.field
    const span = group.span
    if (field.kind !== "reference" || field.nullable || span.file !== model.origin.span.file ||
      member.span.file !== span.file || member.span.start <= span.start || member.span.end >= span.end ||
      [...model.fields.values()].some(f => f.span.end > span.start) ||
      old.keyGroups.some(g => g.kind !== "partialUnique" && g.fields[0]?.field.id === field.id ||
        (g.kind === "index" ? g.span.end > span.start : g.span.start < span.end && span.start < g.span.end))) return
    // 组间无序，组内按实际列序。只关联原列表末尾新增的单列普通索引。
    const matches = (entry: ModelEntry, raw: unknown) => {
      const groups = entry.keyGroups.filter(g => g.kind === "index").map(g => g.fields.map(m => m.field.id))
      return groups.length ? isDeepStrictEqual(groupSet("indexes", groups), groupSet("indexes", raw)) : raw === null
    }
    if (!matches(old, change.before) || !matches(model, change.after)) throw new Error("索引差异与两版键序不符")
    return {
      binding: { applicationId: this.#assembly.context.application.id, moduleId: field.moduleId,
        modelId: id, fieldId: field.id },
      column: field.column, fieldSpan: field.span, groupSpan: span, memberSpan: member.span,
    }
  }

  #selectedOperation(id: string) {
    const op = this.#operations.get(id)?.origin
    if (!op) return { kind: "gap", reason: "not-in-selected-plan" } as const
    return { kind: "selected" as const, moduleId: op.moduleId, providerModuleId: op.model.moduleId,
      name: op.name, span: op.span, ...(op.access && { access: op.access }) }
  }

  #migrationSite(entity: "model" | "field", id: string, span: unknown, physical: unknown) {
    const { project, application } = this.#assembly.context
    const scope = { buildId: this.#buildId, revision: this.#revision, projectId: project.id, applicationId: application.id }
    const field = entity === "field" ? this.#fields.get(id) : undefined
    const model = entity === "model" ? this.#models.get(id)?.origin
      : field && this.#models.get(field.modelId)?.origin
    if (!model) {
      if (span !== null || physical !== null) throw new Error("迁移对象与当前装配不符")
      const other = entity === "field" ? this.#models.get(id)?.origin : this.#fields.get(id)
      if (other) return { ...scope, declaration: null, reason: "identity-kind-changed" as const,
        otherDeclaration: { entity: entity === "field" ? "model" : "field", id, moduleId: other.moduleId,
          modelId: "modelId" in other ? other.modelId : id, span: other.span } }
      return { ...scope, declaration: null, reason: "not-in-selected-plan" as const }
    }
    const site = field ?? model
    const mapping = record(physical)
    if (spanKey(location(span)) !== spanKey(site.span) || mapping.table !== model.table ||
      mapping.column !== (field?.column ?? null)) throw new Error("迁移位置或物理映射与当前声明不符")
    return { ...scope, declaration: { entity, id, name: site.name, span: site.span,
      moduleId: model.moduleId, modelId: model.id, table: model.table, column: field?.column ?? null } }
  }

  query({ revision, buildId, targetDigest, roots, candidate }: ApiQuery, traces: Iterable<unknown> = [],
    reports: Iterable<unknown> = [], samples: Iterable<unknown> = []) {
    if (!Array.isArray(roots) || !roots.length || roots.length > maxRoots) {
      throw new RangeError(`一次查询需要 1 到 ${maxRoots} 个起点`)
    }
    const wanted = new Set<string>()
    const sampleIds = new Set<string>()
    const verifications = new Set<string>()
    if (text(revision) === this.#revision && text(buildId) === this.#buildId) {
      for (const root of roots) {
        if ((this.#candidate || candidate !== undefined) &&
          (!("operationId" in root) || "traceId" in root || "sampleId" in root)) {
          throw new Error("候选查询只按根操作追溯静态来源，执行记录请独立核对")
        }
        const keys = ["operationId", "serviceId", "lockId", "span", "moduleId", "modelId"]
        if (keys.filter(key => key in root).length !== 1) throw new Error("请指定一个操作、Service、锁、模型、包或源码位置")
        if ("traceId" in root && !("operationId" in root)) throw new Error("核对追踪号需要根操作身份")
        if ("callOffset" in root && !this.#consumer) throw new Error("续查消费调用需要对应的消费材料")
        if ("fieldId" in root && !("modelId" in root)) throw new Error("字段查询需要所属模型身份")
        if ("enumKey" in root && (!("fieldId" in root) || !root.fieldId || typeof root.enumKey !== "string")) {
          throw new Error("枚举查询需要所属模型、字段身份和文本键")
        }
        if ("sampleId" in root) {
          if (!("operationId" in root) || "traceId" in root || "inputPath" in root) {
            throw new Error("独立采样需要根操作，不能同时指定请求追踪号或原项")
          }
          sampleIds.add(text(root.sampleId))
          verifications.add(text(root.verificationId))
        } else if ("verificationId" in root && !("modelId" in root)) throw new Error("单独查询核对报告需要模型身份")
        if ("inputPath" in root && (!("traceId" in root) || !Array.isArray(root.inputPath) ||
          root.inputPath.length < 1 || root.inputPath.length > 2 ||
          root.inputPath.some((i: unknown) => typeof i !== "number" || !Number.isSafeInteger(i) || i < 0))) {
          throw new Error("原项查询需要追踪号及一至两个从零开始的输入下标")
        }
        if ("traceId" in root && this.#operations.has(root.operationId)) wanted.add(text(root.traceId))
        if ("verificationId" in root && this.#models.has(root.modelId)) verifications.add(text(root.verificationId))
      }
    }
    // 普通计划仍可按声明反查。原件与构建不符或涉及保护用途时，不读取普通观察。
    const staticOnly = this.#sensitive || !this.#verifiedBuild
    if (staticOnly) {
      wanted.clear()
      sampleIds.clear()
      verifications.clear()
    }
    const records = collectRecords("traceId", wanted, traces)
    const observations = collectRecords("sampleId", sampleIds, samples)
    for (const trace of records.values()) {
      if (trace?.buildId === buildId && typeof trace.verificationId === "string") verifications.add(trace.verificationId)
    }
    const events = new Map<string, Invalidation>()
    const checks = collectRecords("verificationId", verifications, reportsOnly(reports, buildId, verifications, events))
    const results = roots.map((root: ApiQuery["roots"][number]): ApiResult => {
      if (revision !== this.#revision) return { kind: "gap" as const, reason: "revision-mismatch" }
      if (buildId !== this.#buildId) return { kind: "gap" as const, reason: "build-mismatch" }
      const unavailable = { kind: "gap" as const, reason: this.#sensitive ? "sensitive-static-only" : "build-mismatch" }
      if (staticOnly && "sampleId" in root) return unavailable
      const stale = { kind: "gap" as const, reason: "stale-offset" }
      if ("modelId" in root) {
        const entry = this.#models.get(text(root.modelId))
        if (!entry) return { kind: "gap" as const, reason: "model-not-found" }
        const details = root.fieldId === undefined ? undefined : entry.details.get(text(root.fieldId))
        if (root.fieldId !== undefined && !details) return { kind: "gap", reason: "field-not-found" }
        // 值域是声明依据，按字段独立定位，不把全部合法键复制到每个投影或执行记录。
        const member = root.enumKey === undefined ? undefined : details?.enumValues?.get(root.enumKey)
        if (root.enumKey !== undefined && !member) return { kind: "gap", reason: "enum-key-not-found" }
        const items = member ? [member.field, member]
          : details?.items ?? entry.items
        const id = root.verificationId
        const verified = this.#sensitive || (staticOnly && id) ? unavailable
          : id ? protection(buildId, targetDigest, id, checks.get(id), [entry], { root, models: this.#models }, this.#deleteLocks)
          : { kind: "gap" as const, reason: "static-only" }
        const basis = [revision, buildId, "model", root.modelId, root.fieldId, id, targetDigest]
        if (member) basis.push(member.key)
        const part = verifiedPage<ModelItem>(this, items, root.offset, basis, verified, events)
        if (!part) return stale
        const bindings = part.items.filter(item => "amount" in item)
        const sites = part.items.filter(item => "role" in item && item.role !== "writeTarget")
        const lockSites = sites.filter(site => site.role === "lockCandidate")
        const system = root.fieldId && entry.byId.get(root.fieldId)?.system
        const uses = sites.filter(site => site.role === "use")
        const resultSites = uses.filter(site => site.use.resultName)
        const localSites = uses.filter(site => site.use.localName || site.use.localSource)
        const ordinary = system ? [] : uses.filter(({ use }) => !use.resultName && !use.localName && !use.localSource)
        const orderSites = ordinary.filter(site => site.use.role === "order")
        // 同一直接列可同时投影、筛选和排序。按用途归类，投影别名不计入请求字段。
        const projection = ({ operation, use }: typeof uses[number]) => use.masked || use.join?.projection ||
          this.#hasAuthenticationPages && operation.kind === "query" && use.role === "read"
        const projectionSites = uses.filter(projection)
        const aggregateSites = ordinary.filter(site => site.use.role === "aggregate")
        const preconditionSites = ordinary.filter(site => isPrecondition(site.use))
        const inputSites: FieldSite[] = ordinary.filter(site => site.use.role !== "order" && site.use.role !== "aggregate" &&
          !isPrecondition(site.use) && !projection(site))
        for (const site of sites) if (site.role === "authentication") inputSites.push(site)
        return { kind: "model" as const, origin: entry.origin,
          ...(!details && {
            writeSites: part.items.filter(item => "role" in item && item.role === "writeTarget"),
            writeCoverage: { scope: "selected-operations" as const, siteCount: entry.writeCount,
              otherWriters: "unverified" as const },
          }),
          fields: part.items.filter(item => "column" in item),
          keyGroups: part.items.filter(item => "fields" in item),
          ...(details?.enumValues && { enumValues: part.items.filter(item => "key" in item) }),
          ...(bindings.length && { currencyBindings: bindings }),
          ...(system && sites.length && { systemSites: sites }),
          ...(inputSites.length && { inputSites }),
          ...(localSites.length && { localSites }),
          ...(orderSites.length && { orderSites }),
          ...(aggregateSites.length && { aggregateSites }),
          ...(preconditionSites.length && { preconditionSites }),
          ...(lockSites.length && { lockSites }),
          ...(projectionSites.length && { projectionSites }),
          ...(resultSites.length && { resultSites }),
          protection: part.protection, ...part.next }
      }
      if ("moduleId" in root) {
        const entry = this.#assembly.modules.get(text(root.moduleId))
        if (!entry) return { kind: "gap" as const, reason: "module-not-found" }
        const part = page(this, entry.sites, root.offset, [revision, buildId, "module", root.moduleId])
        if (!part) return stale
        return { kind: "module" as const, module: entry.owner, sites: part.items, ...part.next }
      }
      if ("span" in root || "serviceId" in root || "lockId" in root) {
        const [kind, id, index] = "span" in root ? ["span", spanKey(root.span), this.#positions] as const
          : "lockId" in root ? ["lock", text(root.lockId), this.#locks] as const
          : ["service", text(root.serviceId), this.#assembly.callers] as const
        const sites = index.get(id)
        if (!sites) return { kind: "gap" as const, reason: kind + "-not-found" }
        const part = page(this, sites, root.offset, [revision, buildId, kind, id])
        if (!part) return stale
        return { kind: "sites" as const, sites: part.items, ...part.next }
      }
      let projection: Projection | undefined
      if (this.#candidate || candidate !== undefined) {
        const checked = this.#candidate
        if (!checked || !candidate || candidate.candidateId !== checked.identity.candidateId ||
          candidate.consumerProjectId !== checked.identity.consumerProjectId || candidate.target !== checked.identity.target) {
          return { kind: "gap", reason: "candidate-mismatch" }
        }
        const selected = checked.links.get(root.operationId)
        if (!selected) return { kind: "gap", reason: "operation-not-in-candidate" }
        projection = { status: "candidate-only", ...checked.identity, ...selected }
        if (this.#consumer) {
          const consumer = this.#consumer(root.operationId, "callOffset" in root ? root.callOffset : undefined)
          if (!consumer) return stale
          projection.consumer = consumer
        }
      }
      const membership = this.#assembly.members.get(text(root.operationId))
      if (!membership) return { kind: "gap" as const, reason: "operation-not-found" }
      if (!membership.group.selectedAt) {
        return { kind: "declaration" as const, membership, execution: { kind: "gap" as const, reason: "not-selected" } }
      }
      const auth = this.#authentication.get(root.operationId)
      if (auth) {
        const part = page(this, auth.uses, root.offset, [revision, buildId, "authentication", root.operationId])
        if (!part) return stale
        return { kind: "operation", membership, origin: auth.origin, uses: part.items,
          execution: unavailable, protection: unavailable, ...part.next }
      }
      const entry = required(this.#operations.get(root.operationId))
      if ("sampleId" in root) {
        const { sampleId, verificationId, operationId } = root
        const sample = explain(entry, buildId, sampleId, verificationId, observations.get(sampleId))
        if (sample.kind === "gap") return sample
        const verified = protection(buildId, targetDigest, verificationId, checks.get(verificationId),
          required(this.#dependencies.get(operationId)), { operationId, sample: true }, this.#deleteLocks)
        const part = verifiedPage(this, sample.nodes, root.offset, [revision, buildId, operationId, targetDigest, sample],
          verified, events)
        if (!part) return stale
        return { ...sample, origin: entry.origin, nodes: part.items, protection: part.protection, ...part.next }
      }
      const observed = staticOnly && root.traceId ? unavailable : root.traceId
        ? execution(entry, buildId, records.get(root.traceId), root.inputPath, this.#hasAccessExceptions)
        : { kind: "gap" as const, reason: "no-trace-requested" }
      const verify = (): Verification => {
        if (this.#sensitive) return unavailable
        if (observed.kind === "gap") return root.traceId ? observed : { kind: "gap" as const, reason: "static-only" }
        const { verificationStatus, verificationAllowed, verificationId, sqlCount } = observed
        if (verificationStatus === "notReached" || verificationStatus === "unavailable") {
          return { kind: verificationStatus }
        }
        const collection = "collection" in entry ? entry.collection : undefined
        if (!verificationId || (entry.lock || collection) && verificationStatus !== "checked") {
          return { kind: "gap" as const, reason: "verification-unrecorded" }
        }
        return protection(buildId, targetDigest, verificationId, checks.get(verificationId),
          required(this.#dependencies.get(entry.origin.id)),
          { operationId: entry.origin.id, sqlCount, verificationAllowed, ...(collection && { collection: collection.relation }) },
          this.#deleteLocks)
      }
      // 只固定该起点所依赖的观察。追加其他追踪号不会使此前的结果过期。
      const verified = verify()
      const basis = [revision, buildId, "operation", root.operationId, root.traceId, root.inputPath, targetDigest, observed]
      if (this.#candidate) basis.push(this.#candidate.evidenceId)
      const part = verifiedPage(this, entry.uses, root.offset, basis, verified, events)
      if (!part) return stale
      return { kind: "operation" as const, membership, ...entry, uses: part.items,
        ...(projection && { candidate: projection }), execution: observed, protection: part.protection, ...part.next }
    })
    return structuredClone({
      revision: this.#revision, buildId: this.#buildId, maxRequestBytes: this.#maxRequestBytes,
      assembly: this.#assembly.context, coverage: "provided-plan", authorization: "requirements-only", results,
    })
  }
}
