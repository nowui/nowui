import { isDeepStrictEqual as same } from "node:util"
import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import type { ClientSource } from "./client.js"
import { apiPackage, type ClientInstallation } from "./consumer.js"
import type { ConsumerFacts, StateSite } from "./facts.js"
import { children, imported } from "./lower-navigation.js"
import { stateBinding } from "./lower-state.js"

// 受信调用方从独立核准的同一投影和原生成件取得。安装目录不能自证，编译也不发调用票据。
export interface ShowProjection {
  readonly providerApplicationId: string
  readonly target: ClientSource["target"]
  readonly buildId: string
  readonly candidateId: string
  readonly installation: NonNullable<ConsumerFacts["installation"]>
  readonly operation: {
    readonly operationId: string
    readonly name: string
    readonly kind: "query"
    readonly input: { readonly kind: "uuid", readonly name: string }
    readonly output: {
      readonly kind: "nullableObject"
      readonly name: string
      readonly fields: readonly { readonly name: string, readonly kind: string, readonly nullable: boolean }[]
    }
  }
}

export function showSource(client: ClientSource, installation: ClientInstallation | undefined,
  consumer: ConsumerFacts | undefined, approved: ShowProjection | undefined) {
  const call = consumer?.calls[0]
  const projection = installation?.projection
  const at = call?.operationSpan ?? client.pages[0]?.hooks[0]?.span ?? client.entry
  if (!projection || !installation || !consumer?.installation?.files || consumer.status !== "checked" ||
    !approved?.installation || client.target !== approved.target ||
    client.application.id !== approved.installation.consumerProjectId || !same(approved.installation, consumer.installation)) {
    throw new ApiError(at, "无法核实本端展示查询的原投影与实际安装")
  }
  const { map, operations } = projection
  const { operation, providerApplicationId, buildId, candidateId } = approved
  const index = map.operations.findIndex(o => o.operationId === call?.operationId)
  const mapped = map.operations[index]
  const contract = operations[index]
  if (!call || !mapped || !contract || !operation || map.providerApplicationId !== providerApplicationId ||
    map.buildId !== buildId || map.candidateId !== candidateId ||
    operation.operationId !== call.operationId || operation.name !== call.name || mapped.name !== call.name ||
    mapped.kind !== undefined || operation.kind !== "query" || contract.kind !== "query" ||
    operation.output?.kind !== "nullableObject" || !same(operation.input, { kind: "uuid", name: contract.input?.name }) ||
    !same(contract.input, { ...operation.input, optional: false, nullable: false }) ||
    !same(contract.output, operation.output) || !Array.isArray(contract.output.fields) ||
    contract.output.fields.some(f => !f || typeof f.name !== "string") ||
    !same(mapped.input, [contract.input.name]) ||
    !same(mapped.output, contract.output.fields.map(f => contract.output.name + "." + f.name))) {
    throw new ApiError(at, "展示查询需要获准的原操作、单个 UUID 输入及可空对象输出")
  }
  if (consumer.calls[1]) throw new ApiError(consumer.calls[1].span, "只支持一次展示查询")
  const page = client.pages[0]
  const hook = page?.hooks[0]
  const request = client.requests?.[0]
  const origin = request?.origins[0]
  if (!page || client.pages.length !== 1 || !hook || hook.name !== "onShow" || page.hooks.length !== 1 ||
    client.requests?.length !== 1 || !same(call.span, request?.span) || request?.origins.length !== 1 ||
    origin?.kind !== "lifecycle" || origin.via.length || !same(origin.span, hook.span)) {
    throw new ApiError(origin?.span ?? call.span, "查询须由初始页面的 onShow 直接发起一次")
  }
  return { call, hook, contract, requests: installation.requests, providerApplicationId, buildId, candidateId }
}

async function binding(project: Project, node: ts.Identifier, name: string) {
  const symbol = await project.checker.getSymbolAtLocation(node)
  const spec = await symbol?.declarations[0]?.resolve()
  check(spec && ts.isImportSpecifier(spec) && (spec.propertyName ?? spec.name).text === name,
    node, "须直接使用已核实的公开导入")
  const statement = spec.parent.parent.parent
  check(ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.moduleSpecifier.text === apiPackage, node, "展示查询须来自本端 API 根入口")
  return { importSpan: location(statement.moduleSpecifier), bindingSpan: location(spec) }
}

export async function lowerShow(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, sdk: string, method: ts.ObjectLiteralElementLike, source: ReturnType<typeof showSource>) {
  const { call, hook, contract, requests, providerApplicationId, buildId, candidateId } = source
  const init = stateBinding(root, prefix, state)
  check(!init.call.questionDotToken, init.call, "展示状态须直接绑定初值和更新函数")
  check(ts.isMethodDeclaration(method) && same(location(method), hook.span) && method.body &&
    !method.asteriskToken && !method.parameters.length && method.modifiers?.length === 1 &&
    method.modifiers[0]?.kind === ts.SyntaxKind.AsyncKeyword, method, "需要无参 async onShow 方法")
  const [first, second, extra] = method.body.statements
  check(first && ts.isVariableStatement(first) && (first.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const,
    first ?? method, "请用 const 直接等待查询结果")
  const [result, more] = first.declarationList.declarations
  check(!more && result && ts.isIdentifier(result.name) && result.initializer && ts.isAwaitExpression(result.initializer),
    more ?? result?.initializer ?? first, "请直接等待一次请求")
  const request = result.initializer.expression
  check(ts.isCallExpression(request) && requests.has(request) && same(call.span, location(request)) &&
    ts.isIdentifier(request.expression) && request.arguments.length === 2, request, "请求未绑定本次快照的原操作")
  const [operation, input] = request.arguments
  check(operation && ts.isIdentifier(operation) && input && ts.isObjectLiteralExpression(input),
    input ?? request, "请直接传入操作和输入对象")
  const [arg, other] = input.properties
  check(!other && arg && ts.isPropertyAssignment(arg) && ts.isIdentifier(arg.name) && arg.name.text === contract.input.name,
    other ?? arg ?? input, "请只提供原查询的 UUID 输入")
  // 仅保留源码已有的公开常量，不把它用作身份、凭据或访问资格。
  const literal = arg.initializer
  check(ts.isStringLiteral(literal) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(literal.text),
    literal, "展示查询只支持小写 UUID 字符串字面量")
  check(!extra, extra ?? method, "展示查询不能跳过其他动作")
  check(second && ts.isExpressionStatement(second) && ts.isCallExpression(second.expression),
    second ?? method, "请直接更新展示状态")
  const set = second.expression
  const expr = set.arguments[0]
  check(ts.isIdentifier(set.expression) && !set.questionDotToken && set.arguments.length === 1 &&
    expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
    ts.isStringLiteral(expr.right) && expr.right.text === "", set, "可空结果须显式回退为空字符串")
  const field = expr.left
  check(ts.isPropertyAccessExpression(field) && field.questionDotToken && ts.isPropertyAccessExpression(field.expression),
    field, "请从可空结果直接读取一列")
  const row = field.expression
  check(!row.questionDotToken && ts.isIdentifier(row.expression) && row.name.text === contract.output.name,
    row, "对象须来自本次请求的公开结果")
  const column = contract.output.fields.find(f => f.name === field.name.text)
  check(column && column.nullable === false && (column.kind === "uuid" || column.kind === "text"),
    field.name, "展示字段须为原投影中的非空字符串列")
  const [text, next] = children(root)
  check(!next && text && ts.isJsxElement(text), next ?? text ?? root, "展示页只支持一个直接 Text")
  const child = text.children[0]
  check(text.children.length === 1 && child && ts.isJsxExpression(child) && !child.dotDotDotToken &&
    child.expression && ts.isIdentifier(child.expression), child ?? text, "正文须直接读取本次状态")
  const [bound, read, setter, write, declared, used] = await project.checker.getSymbolAtLocation([
    init.value, child.expression, init.setter, set.expression, result.name, row.expression,
  ])
  check(bound && bound === read, child.expression, "正文未绑定本次状态")
  check(setter && setter === write, set.expression, "回填未绑定本次更新函数")
  check(declared && declared === used, row.expression, "回填未绑定本次请求结果")
  return {
    span: state.span, importSpan: await imported(project, init.id, sdk),
    initial: init.initial.text, initialSpan: state.initialSpan, bindingSpan: state.bindings[0]!, setterSpan: state.bindings[1]!,
    text, expressionSpan: location(child.expression), hookSpan: hook.span,
    query: {
      providerApplicationId, buildId, candidateId, operationId: call.operationId, name: call.name,
      span: call.span, requestSpan: call.requestSpan, operationSpan: call.operationSpan,
      requestImport: await binding(project, request.expression, "request"),
      operationImport: await binding(project, operation, call.name),
      awaitSpan: location(result.initializer), resultSpan: location(result.name),
      input: { name: arg.name.text, span: call.inputSpan, nameSpan: location(arg.name),
        value: literal.text, valueSpan: location(literal) },
    },
    update: {
      span: location(set), setterSpan: location(set.expression), expressionSpan: location(expr),
      receiverSpan: location(row.expression), object: row.name.text, objectSpan: location(row.name),
      field: field.name.text, fieldSpan: location(field.name), kind: column.kind,
      fallback: expr.right.text, fallbackSpan: location(expr.right),
    },
  }
}
