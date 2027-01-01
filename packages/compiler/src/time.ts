import * as ts from "typescript/ast"
import { SymbolFlags, type Project, type Symbol as Binding, type Type } from "typescript/async"
import { ApiError, location } from "./api/source.js"
import { wrapped } from "./symbols.js"

export interface TimeArgument {
  method: Binding
  assertion: ts.AssertionExpression | ts.NonNullExpression
  source: ts.Expression
  use?: ts.Identifier
  optionalReceiver?: ts.Expression
}

// 比较两侧都可经常量转交。只在遇到断言时记录原值，不用普通初始化式替换判空后的使用处。
export function collectTimeArguments(calls: ReadonlyMap<ts.Expression, Binding>,
  bindings: ReadonlyMap<ts.Node, Binding>, result: TimeArgument[]) {
  const constants = new Map<Binding, ts.Expression>()
  for (const [name, symbol] of bindings) {
    const decl = name.parent
    if (ts.isVariableDeclaration(decl) && decl.name === name && decl.initializer &&
      ts.isVariableDeclarationList(decl.parent) && decl.parent.flags & ts.NodeFlags.Const)
      constants.set(symbol, decl.initializer)
  }
  for (const [argument, method] of calls) {
    const parent = argument.parent
    const optional = (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.questionDotToken
    let value = argument
    let use: ts.Identifier | undefined
    let candidate: TimeArgument | undefined
    const seen = new Set<ts.Expression>()
    while (!seen.has(value)) {
      seen.add(value)
      let assertion: TimeArgument["assertion"] | undefined
      while (wrapped(value)) {
        // 接收方自身的可选链会判空，实参不能借用这一判断。
        if (ts.isAssertionExpression(value) || (!optional && ts.isNonNullExpression(value))) assertion ??= value
        value = value.expression
      }
      if (assertion) {
        candidate = { method, assertion, source: value, ...(use && { use }),
          ...(optional && { optionalReceiver: argument }) }
        use = undefined
      }
      if (!ts.isIdentifier(value)) break
      use ??= value
      const symbol = bindings.get(value)
      const initial = symbol && constants.get(symbol)
      if (!initial) break
      value = initial
    }
    if (candidate) result.push(candidate)
  }
}

// 从实际消费声明解析 Core 的公开类型。另一包的同名类、同名方法不能代替原声明。
export async function checkTimeArguments(project: Project, declaration: ts.SourceFile, args: readonly TimeArgument[]) {
  const specifier = declaration.imports.find(s => ts.isStringLiteral(s) && s.text === "@nowui/core")
  if (!specifier || !ts.isStringLiteral(specifier)) return
  const { checker, program } = project
  const resolved = await program.getResolvedModuleFromModuleSpecifier(specifier)
  if (!resolved?.isExternalLibraryImport || resolved.packageId?.name !== "@nowui/core" ||
    resolved.packageId.subModuleName !== "dist/index.d.ts") return
  const root = await checker.getSymbolOfSourceFile(resolved.resolvedFileName)
  if (!root) return
  const exports = await checker.getExportsOfModule(root)
  const domains = new Map<Binding, Type>()
  for (const method of new Set(args.map(arg => arg.method))) {
    const owner = await checker.getParentOfSymbol(method)
    if (!owner || !["DateOnly", "TimeOnly", "LocalDateTime", "Instant"].includes(owner.name)) continue
    const entry = exports.find(s => s.name === owner.name)
    if (entry && (entry.flags & SymbolFlags.Alias ? await checker.getAliasedSymbol(entry) : entry) === owner)
      domains.set(method, await checker.getDeclaredTypeOfSymbol(owner))
  }
  const selected = args.filter(arg => domains.has(arg.method))
  if (!selected.length) return
  const needed = new Set<ts.Expression>()
  for (const arg of selected) {
    needed.add(arg.source)
    if (arg.use) needed.add(arg.assertion).add(arg.use)
    if (arg.optionalReceiver) needed.add(arg.optionalReceiver)
  }
  const nodes = [...needed]
  const inputs = await checker.getTypeAtLocation(nodes)
  const types = new Map(nodes.map((node, i) => [node, inputs[i]!]))
  // TS7 仅支持逐对判定。类型在本次快照内共享，同域及已核过的类型对无需重复请求。
  const checked = new Map<Type, Set<Type>>()
  async function fits(input: Type, domain: Type) {
    if (input === domain || checked.get(domain)?.has(input)) return true
    if (!await checker.isTypeAssignableTo(input, domain)) return false
    if (!checked.has(domain)) checked.set(domain, new Set())
    checked.get(domain)!.add(input)
    return true
  }
  for (const arg of selected) {
    const input = types.get(arg.source)!
    // 可选链会在调用前排除空值，仅接收方可按完整可空类型核实。
    const domain = arg.optionalReceiver ? types.get(arg.optionalReceiver)! : domains.get(arg.method)!
    // 宽类型常量可在使用处判空或收窄。只有原值确实符合该宽类型时才可采用收窄结果。
    if (arg.use && types.get(arg.use) === domain && types.get(arg.assertion) !== domain &&
      await fits(input, types.get(arg.assertion)!)) continue
    if (!await fits(input, domain))
      throw new ApiError(location(arg.assertion), "时间比较须使用同一时间域的原值",
        "请保留原时间值并先判空，不能用断言把显示文本或其他时间域当作原值。",
        [new ApiError(location(arg.source), "断言前的原值在此处").diagnostic])
  }
}
