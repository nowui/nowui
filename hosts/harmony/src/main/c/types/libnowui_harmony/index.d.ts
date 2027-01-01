export interface Label {
  readonly reference: number
  readonly value: string
}

export function readTexts(generation: bigint, digest: Uint8Array, build: string, abi: string,
  theme: string, manifest: Uint8Array, page: Uint8Array): Label[]

/** 仅核验并保留六位微秒 UTC 原文。原键、字段用途和当前资格由宿主另核。 */
export function readInstant(utf8: Uint8Array): string | undefined

export interface InputBinding {
  readonly input: number
  readonly echo: number
  readonly label: string
}

export function readInput(generation: bigint, digest: Uint8Array, build: string, abi: string,
  theme: string, manifest: Uint8Array, page: Uint8Array): InputBinding
