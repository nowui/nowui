export interface Label {
  readonly reference: number
  readonly value: string
}

export function readTexts(generation: bigint, digest: Uint8Array, build: string, abi: string,
  theme: string, manifest: Uint8Array, page: Uint8Array): Label[]
