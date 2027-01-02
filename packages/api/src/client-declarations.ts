type Declaration = { name: string, input: string, output: string, error: string }

export function nameOf(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_]*$/.test(value) ||
      value === "prototype" || value === "constructor") throw new Error("公开名称无效")
  return value
}

export function operationName(value: unknown) {
  const name = nameOf(value)
  if (["request", "InputOf", "OutputOf", "ErrorOf", "isApiError", "default", "then"].includes(name)) {
    throw new Error("操作名称与公开入口冲突")
  }
  return name
}

// 只渲染本次操作的公开合同。批量命令的嵌套列检查由对应生成器提供。
export function clientDeclarations(operations: readonly Declaration[], check = "") {
  const contracts = operations.map(op => `  ${op.name}: {
    input: ${op.input}
    output: ${op.output}
    error: ${op.error}
  }`)
  const members = operations.map(({ name }, index) =>
    `declare const op${index}: Operation<"${name}">\nexport { op${index} as ${name} }`)
  return `declare const identity: unique symbol
type Contracts = {
${contracts.join("\n")}
}
type Operation<K extends keyof Contracts = keyof Contracts> = { readonly [identity]: K }
export type InputOf<O extends Operation> = Contracts[O[typeof identity]]["input"]
export type OutputOf<O extends Operation> = Contracts[O[typeof identity]]["output"]
export type ErrorOf<O extends Operation> = Contracts[O[typeof identity]]["error"]
export declare function isApiError<O extends Operation>(operation: O, error: unknown): error is ErrorOf<O>
export declare function request<O extends Operation, const I extends InputOf<NoInfer<O>>>(
  operation: O, input: I & Record<Exclude<keyof I, keyof InputOf<NoInfer<O>>>, never>${check}
): Promise<OutputOf<O>>

${members.join("\n")}
`
}
