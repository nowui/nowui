import { isDeepStrictEqual as same } from "node:util"
import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, check, location } from "./api/source.js"
import { rowRead } from "./lower-list.js"
import type { ClientSource } from "./client.js"
import { apiPackage, type ClientInstallation } from "./consumer.js"
import type { ConsumerFacts, StateSite } from "./facts.js"
import { children, imported } from "./lower-navigation.js"
import { stateBinding, stateBindings } from "./lower-state.js"

// 受信调用方从独立核准的同一投影和原生成件取得。安装目录不能自证，编译也不发调用票据。
export interface ShowProjection {
  readonly providerApplicationId: string
  readonly target: ClientSource["target"]
  readonly buildId: string
  readonly candidateId: string
  readonly installation: NonNullable<ConsumerFacts["installation"]>
  // 仅由提供方核对本次操作的直接主键投影与升序后给出，不能从安装的 UUID 类型推断。
  readonly orderedKey?: string
  readonly operation: {
    readonly operationId: string
    readonly name: string
    readonly kind: "query"
    readonly input: { readonly kind: "page", readonly minPageIndex: number, readonly defaultPageIndex: number,
      readonly maxPageIndex: number, readonly minPageSize: number, readonly defaultPageSize: number,
      readonly maxPageSize: number, readonly maxOffset: number, readonly fields: readonly unknown[] }
    readonly output: { readonly kind: "page", readonly name: string, readonly maxItems: number,
      readonly fields: readonly { readonly name: string, readonly kind: string, readonly nullable: boolean }[] }
  } | {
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
  if (!call || !mapped || !contract || !operation?.input || map.providerApplicationId !== providerApplicationId ||
    map.buildId !== buildId || map.candidateId !== candidateId ||
    operation.operationId !== call.operationId || operation.name !== call.name || mapped.name !== call.name ||
    mapped.kind !== undefined || operation.kind !== "query" || contract.kind !== "query" ||
    !same(contract.output, operation.output) || !Array.isArray(contract.output?.fields) ||
    contract.output.fields.some(f => !f || typeof f.name !== "string")) {
    throw new ApiError(at, "展示查询与同版原操作、原输出或安装不符")
  }
  const { input, output } = operation
  let list: { key: string; text: string } | undefined
  if (input.kind === "page" && output.kind === "page") {
    const key = approved.orderedKey
    const id = output.fields.find(f => f.name === key)
    const text = output.fields.find(f => f.kind === "text")
    const numeric = (name: string, min: number, max: number, value: number) =>
      ({ name, kind: "integer", optional: true, nullable: false, min, max, default: value })
    if (client.target !== "web" || !key || !id || id.nullable !== false || id.kind !== "uuid" ||
      output.name !== "list" || output.fields.length !== 2 || !text || text.nullable !== false || text.name === key ||
      !same(input.fields, []) || input.defaultPageIndex !== 1 || input.defaultPageSize < 1 ||
      input.maxPageSize > 100 || input.defaultPageSize > input.maxPageSize || output.maxItems !== input.maxPageSize ||
      !same(contract.input, { kind: "page", fields: [
        numeric("pageIndex", input.minPageIndex, input.maxPageIndex, input.defaultPageIndex),
        numeric("pageSize", input.minPageSize, input.maxPageSize, input.defaultPageSize)
      ], maxOffset: input.maxOffset }) || !same(mapped.input, ["pageIndex", "pageSize"]) ||
      !same(mapped.output, [...output.fields.map(f => "list." + f.name), "total"])) {
      throw new ApiError(at, "需要受信提供方核实的主键升序、非空正文和无筛选的默认分页")
    }
    list = { key, text: text.name }
  } else if (output.kind !== "nullableObject" || approved.orderedKey !== undefined ||
    !same(input, { kind: "uuid", name: contract.input?.name }) ||
    !same(contract.input, { ...input, optional: false, nullable: false }) ||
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
  return { call, hook, contract, list, requests: installation.requests, providerApplicationId, buildId, candidateId }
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

async function directQuery(project: Project, method: ts.ObjectLiteralElementLike, source: ReturnType<typeof showSource>) {
  const { call, hook, requests, providerApplicationId, buildId, candidateId } = source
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
  check(!extra, extra ?? method, "展示查询不能跳过其他动作")
  check(second && ts.isExpressionStatement(second) && ts.isCallExpression(second.expression),
    second ?? method, "请直接更新展示状态")
  const set = second.expression
  const expr = set.arguments[0]
  return { input, result, set, expr,
    query: {
      providerApplicationId, buildId, candidateId, operationId: call.operationId, name: call.name,
      span: call.span, requestSpan: call.requestSpan, operationSpan: call.operationSpan,
      requestImport: await binding(project, request.expression, "request"),
      operationImport: await binding(project, operation, call.name),
      awaitSpan: location(result.initializer), resultSpan: location(result.name),
    }
  }
}

export async function lowerShow(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[],
  state: StateSite, sdk: string, method: ts.ObjectLiteralElementLike, source: ReturnType<typeof showSource>) {
  const { call, hook, contract } = source
  const init = stateBinding(root, prefix, state)
  check(!init.call.questionDotToken, init.call, "展示状态须直接绑定初值和更新函数")
  const { input, result, set, expr, query } = await directQuery(project, method, source)
  const [arg, other] = input.properties
  check(!other && arg && ts.isPropertyAssignment(arg) && ts.isIdentifier(arg.name) && arg.name.text === contract.input.name,
    other ?? arg ?? input, "请只提供原查询的 UUID 输入")
  // 仅保留源码已有的公开常量，不把它用作身份、凭据或访问资格。
  const literal = arg.initializer
  check(ts.isStringLiteral(literal) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(literal.text),
    literal, "展示查询只支持小写 UUID 字符串字面量")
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
    query: { ...query,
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

export async function lowerShowList(project: Project, root: ts.JsxElement, prefix: readonly ts.Statement[], state: StateSite,
  client: ClientSource, method: ts.ObjectLiteralElementLike, source: ReturnType<typeof showSource>, type?: ts.TypeAliasDeclaration) {
  const site = client.lists?.[0]
  const init = stateBindings(root, prefix, state)
  const initial = init.initial
  const [rowType] = init.call.typeArguments ?? []
  check(initial && ts.isArrayLiteralExpression(initial) && !initial.elements.length &&
    !init.call.questionDotToken && init.call.typeArguments?.length === 1 && rowType && ts.isTypeOperatorNode(rowType) &&
    rowType.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isArrayTypeNode(rowType.type) &&
    ts.isTypeReferenceNode(rowType.type.elementType) && !rowType.type.elementType.typeArguments,
    initial ?? init.call, "请用显式只读行数组及空数组初值")
  check(site && source.list && same(site.sourceSpan, state.bindings[0]) && !site.aliases &&
    same(location(initial), state.initialSpan), root, "列表应直接取本次状态首绑定")
  const name = rowType.type.elementType.typeName
  const symbol = await project.checker.getSymbolAtLocation(name)
  check(type && !type.modifiers?.length && !type.typeParameters && ts.isTypeLiteralNode(type.type) &&
    ts.isIdentifier(name) && symbol?.declarations.length === 1 && (await symbol.declarations[0]!.resolve()) === type,
    name, "行类型必须取本页原声明")
  const columns = new Set([source.list.key, source.list.text])
  for (const prop of type.type.members) {
    check(ts.isPropertySignatureDeclaration(prop) && ts.isIdentifier(prop.name) && columns.delete(prop.name.text) &&
      !prop.postfixToken && prop.modifiers?.length === 1 && prop.modifiers[0]?.kind === ts.SyntaxKind.ReadonlyKeyword &&
      prop.type?.kind === ts.SyntaxKind.StringKeyword, prop, "行成员须为本次投影的原键与正文")
  }
  check(!columns.size, type, "行成员不完整")
  const { input, set, expr, query } = await directQuery(project, method, source)
  check(!input.properties.length, input.properties[0] ?? input, "查询列表只支持原默认分页的空对象")
  check(ts.isIdentifier(set.expression) && !set.questionDotToken && set.arguments.length === 1 && expr &&
    ts.isPropertyAccessExpression(expr) && !expr.questionDotToken && ts.isIdentifier(expr.expression) &&
    expr.name.text === "list", expr ?? set, "请直接传入本次查询的原列表")
  const update = client.listUpdates?.[0]
  check(update && !client.listUpdates?.[1] && same(update.stateSpan, state.span) && same(update.querySpan, query.span) &&
    same(update.resultSpan, query.resultSpan) && same(update.callSpan, location(set)) &&
    same(update.setterSpan, location(set.expression)) && same(update.argumentSpan, location(expr)) &&
    same(update.receiverSpan, location(expr.expression)) && same(update.memberSpan, location(expr.name)),
    expr, "回填必须来自同次查询的原结果和当前列表的更新函数")
  if (site.rowKey !== source.list.key) throw new ApiError(site.keySpan, "行键须为本次原模型升序主键")
  const { list, text, textField, access } = await rowRead(project, root, site)
  check(same(location(list), site.span), list, "列表来源不符")
  if (textField !== source.list.text) throw new ApiError(access.fieldSpan, "请直接读取本行已核准的非空正文")
  const { itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan } = site
  const { callSpan, setterSpan, argumentSpan, receiverSpan, memberSpan } = update
  return {
    list, text, access, data: { itemsSpan, sourceSpan, arraySpan: state.initialSpan, rowKey, keySpan, callbackSpan, rowSpan, textField },
    span: state.span, importSpan: await imported(project, init.id, client.sdk.name), setterSpan: state.bindings[1]!,
    hookSpan: source.hook.span, query: { ...query, input: { span: location(input) } },
    update: { span: callSpan, setterSpan, argumentSpan, receiverSpan, memberSpan },
  }
}
