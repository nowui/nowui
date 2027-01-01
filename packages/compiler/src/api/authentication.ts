import * as ts from "typescript/ast"
import { check, location } from "./source.js"
import { call, parameters, type Reader } from "./syntax.js"

// public 也适用于普通操作。只有实际绑定的 SDK 调用才进入专用认证检查。
export function callsAuthentication(reader: Reader, body: ts.Block) {
  const first = body.statements[0]
  if (!first || !(ts.isExpressionStatement(first) || ts.isReturnStatement(first))) return false
  const value = first.expression
  return !!value && ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) &&
    reader.bindings.sdkExport(value.expression.expression) === "authentication"
}

// 只接受原参数直传的一次 SDK 调用。参数结构相同不能证明来自本次请求。
export function authentication(reader: Reader, access: ts.Node, request: ts.Node | undefined,
  response: ts.Node | undefined, execute: ts.MethodDeclaration, body: ts.Block) {
  check(ts.isStringLiteral(access) && access.text === "public", access, "认证命令须明确声明公开入口")
  check(request && ts.isIdentifier(request), request ?? access, "认证命令须引用本模块的具名请求")
  const [input] = parameters(execute, 1)
  const [step, extra] = body.statements
  check(step && !extra, extra ?? body, "认证命令只能直接调用一次 SDK")
  const returned = ts.isReturnStatement(step)
  const value = returned || ts.isExpressionStatement(step) ? step.expression : undefined
  check(value, step, "须直接调用认证能力")
  const invocation = call(value, 1)
  const method = invocation.expression
  check(ts.isPropertyAccessExpression(method) && !method.questionDotToken &&
    reader.bindings.sdkExport(method.expression) === "authentication", method, "请直接使用 SDK 的认证能力")
  const intent = method.name.text
  check(["loginWithPassword", "sendLoginCode", "loginWithSms"].includes(intent), method.name, "不支持此认证能力")
  const sends = intent === "sendLoginCode"
  check(returned === sends && (sends ? response && ts.isIdentifier(response) : !response),
    response ?? step, "仅申请登录码须声明响应并直接返回调用结果")
  const argument = invocation.arguments[0]!
  reader.parameter(argument, input!)
  return {
    request: reader.bindings.local(request), execute: location(method.name),
    action: {
      kind: "authentication", access: access.text, accessSpan: location(access),
      intent, parameterSpan: location(input!), inputSpan: location(argument),
      response: response && reader.bindings.local(response),
    },
  }
}
