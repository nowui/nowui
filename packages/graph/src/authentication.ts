import type { SourceSpan } from "@nowui/compiler"
import { moduleFile, type Membership } from "./assembly.js"
import { requestInput, type InputConstraint } from "./constraints.js"
import { location, record, text } from "./evidence.js"
import { ordered, spanKey } from "./locations.js"
import type { FieldOrigin } from "./operation.js"

interface AuthenticationUse {
  role: "userAccount" | "password" | "phone" | "verificationId" | "code"
  direction: "input" | "output"
  span: SourceSpan
  sourceSpan: SourceSpan
  field?: FieldOrigin
  inputConstraint?: InputConstraint
}

function properties(raw: unknown, names: string[]) {
  const data = record(raw)
  if (Object.keys(data).length !== names.length || names.some(key => !Object.hasOwn(data, key))) {
    throw new Error("认证声明缺少必要来源或包含额外字段")
  }
  return data
}

// 仅保留声明位置和具名用途。申请标识的输出与另一操作的输入不能证明同一次认证。
export function authentication(data: Record<string, unknown>, fields: ReadonlyMap<string, FieldOrigin>, manifest: string) {
  properties(data, ["id", "name", "moduleId", "span", "execute", "action"])
  const action = properties(data.action, ["kind", "access", "accessSpan", "parameterSpan", "inputSpan", "intent"])
  const intent = record(action.intent)
  const kind = intent.kind
  if (action.access !== "public" ||
    kind !== "loginWithPassword" && kind !== "sendLoginCode" && kind !== "loginWithSms") {
    throw new Error("认证须由公开根命令直接调用支持的具名能力")
  }
  const origin = {
    id: text(data.id), name: text(data.name), moduleId: text(data.moduleId), kind: "authentication" as const,
    span: location(data.span), execute: location(data.execute),
    access: action.access, accessSpan: location(action.accessSpan), intent: kind,
    parameterSpan: location(action.parameterSpan), inputSpan: location(action.inputSpan),
  } as const
  const { span, accessSpan, parameterSpan, execute, inputSpan } = origin
  moduleFile(manifest, span.file)
  if (!ordered(span, accessSpan, parameterSpan, execute, inputSpan) ||
    accessSpan.end - accessSpan.start < 8 || execute.end - execute.start < kind.length ||
    parameterSpan.end - parameterSpan.start !== inputSpan.end - inputSpan.start) {
    throw new Error("认证根操作、公开声明、形参、调用和原实参须按顺序定位")
  }

  const uses: AuthenticationUse[] = []
  function add(use: AuthenticationUse) {
    const { span, sourceSpan } = use
    moduleFile(manifest, span.file)
    if (span.file !== sourceSpan.file || span.start >= sourceSpan.start ||
      sourceSpan.start >= sourceSpan.end || sourceSpan.end > span.end) {
      throw new Error("认证原列或 SDK 来源须位于对应属性内")
    }
    uses.push(use)
  }
  function sdk(role: "password" | "verificationId" | "code", direction: "input" | "output") {
    const item = properties(intent[role], ["span", "sourceSpan"])
    const span = location(item.span)
    const sourceSpan = location(item.sourceSpan)
    const member = role === "password" ? "password()" : role === "code" ? "verificationCode()" : "verificationId"
    // 即使导入别名只有一个字符，位置也须覆盖接收者、点和完整成员。
    if (span.end !== sourceSpan.end || sourceSpan.end - sourceSpan.start < member.length + 2) {
      throw new Error("认证字段须直接使用原 SDK 声明")
    }
    add({ role, direction, span, sourceSpan })
  }
  function column(role: "userAccount" | "phone") {
    const item = properties(intent[role], ["fieldId", "field", "span"])
    const ref = properties(item.field, ["model", "field", "via", "span"])
    const field = fields.get(text(item.fieldId))
    if (!field || field.moduleId !== origin.moduleId || ref.model !== field.model || ref.field !== field.name ||
      ref.via !== null || field.kind !== "text") throw new Error("认证输入须复用本模块的真实文本列")
    const use: AuthenticationUse = {
      field, role, direction: "input", span: location(item.span), sourceSpan: location(ref.span),
    }
    if (use.sourceSpan.end - use.sourceSpan.start < field.name.length) throw new Error("认证原列位置不完整")
    if (role === "phone") {
      const { inputConstraint } = requestInput(field, { input: role, inputSpan: use.sourceSpan,
        inputConstraint: intent.inputConstraint })
      if (!field.sensitive || !field.nullable || !inputConstraint || inputConstraint.nullable !== false ||
        inputConstraint.maxLength !== undefined || spanKey(inputConstraint.sourceSpan) !== spanKey(use.sourceSpan) ||
        !ordered(use.sourceSpan, inputConstraint.span) || use.sourceSpan.end === inputConstraint.span.start ||
        inputConstraint.span.end >= use.span.end) {
        throw new Error("发码请求须在可空受保护原列上排除空值")
      }
      use.inputConstraint = inputConstraint
    } else if (field.sensitive || field.nullable || use.sourceSpan.end !== use.span.end) {
      throw new Error("口令登录须直接引用非空账号列")
    }
    add(use)
  }
  if (kind === "loginWithPassword") {
    properties(intent, ["kind", "userAccount", "password"])
    column("userAccount")
    sdk("password", "input")
  } else if (kind === "sendLoginCode") {
    properties(intent, ["kind", "phone", "inputConstraint", "verificationId"])
    column("phone")
    sdk("verificationId", "output")
  } else {
    properties(intent, ["kind", "verificationId", "code"])
    sdk("verificationId", "input")
    sdk("code", "input")
  }
  if (uses[1]!.direction === "input" && !ordered(uses[0]!.span, uses[1]!.span)) {
    throw new Error("认证请求须按同一合同的字段声明顺序定位")
  }
  return { origin, uses }
}

export type Authentication = ReturnType<typeof authentication>
export type AuthenticationSite = { role: "authentication"; operation: Authentication["origin"]; use: AuthenticationUse }

// 选用顺序和每项声明已由 checkSelection 逐项核实。集合按实际绑定分开，允许先选分页。
export function checkAuthenticationGroups(selected: readonly Membership[],
  authentications: ReadonlyMap<string, Authentication>, fields: Iterable<FieldOrigin>, requirePages = true) {
  const methods = new Set<string>()
  let login: Membership["group"] | undefined
  let pages: Membership["group"] | undefined
  const sources = new Set<string>()
  let phoneId: string | undefined
  for (const { member, group } of selected) {
    const auth = authentications.get(member.id)
    if (!auth) {
      pages ??= group
      if (pages !== group) throw new Error("认证只能与一个独立普通分页集合同时选用")
      continue
    }
    login ??= group
    if (login !== group) throw new Error("所选认证须在同一集合内")
    methods.add(auth.origin.intent)
    for (const use of auth.uses) {
      if (use.field) sources.add(use.field.modelId)
      if (use.role === "phone") phoneId = use.field?.id
    }
  }
  if (!login || methods.size !== authentications.size || !!pages !== requirePages || login === pages) {
    throw new Error("所选认证须各出现一次，认证与普通分页须分属两个选用集合")
  }
  if (methods.has("sendLoginCode") !== methods.has("loginWithSms")) {
    throw new Error("短信申请和登录须同时选用")
  }
  if (sources.size !== 1) throw new Error("登录与发码须来自同一认证模型")
  // 独立认证只核本次所用的原列。与分页合选时还须排除夹带的保护列。
  if (!pages) return
  for (const field of fields) {
    if (field.sensitive && field.id !== phoneId) throw new Error("独立普通分页装配含认证来源之外的受保护列")
  }
}
