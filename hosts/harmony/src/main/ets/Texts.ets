import { Label, readTexts } from 'libnowui_harmony.so'

// 各字段取自受信安装。每次换装都分配不可复用的代次。
export class Installation {
  readonly generation: bigint
  readonly manifestSha256: string
  readonly buildId: string
  readonly sdkAbi: string
  readonly theme: string

  constructor(generation: bigint, digest: string, build: string, abi: string, theme: string) {
    if (generation <= 0n || generation > 0xffffffffffffffffn ||
      ![digest, build, abi, theme].every((id: string) => /^[0-9a-f]{64}$/.test(id))) {
      throw new Error('Invalid installation')
    }
    this.generation = generation
    this.manifestSha256 = digest
    this.buildId = build
    this.sdkAbi = abi
    this.theme = theme
  }

  same(other: Installation | undefined): boolean {
    return other !== undefined && this.generation === other.generation &&
      this.manifestSha256 === other.manifestSha256 && this.buildId === other.buildId &&
      this.sdkAbi === other.sdkAbi && this.theme === other.theme
  }

  digest(): Uint8Array {
    const digest = new Uint8Array(32)
    for (let i = 0; i < digest.length; ++i) {
      digest[i] = Number.parseInt(this.manifestSha256.slice(i * 2, i * 2 + 2), 16)
    }
    return digest
  }
}

class Request {}

@ObservedV2
export class Texts {
  private current: () => Installation | undefined
  private pending?: Request
  private generation: bigint = 0n
  @Trace private items: Label[] = []

  constructor(current: () => Installation | undefined) {
    this.current = current
  }

  // 在读取文件前取本次唯一交付函数。后发请求、撤回或换窗均使旧函数失效。
  begin(): (manifest: Uint8Array, page: Uint8Array) => boolean {
    const ticket = new Request()
    this.pending = ticket
    const approved = this.current()
    if (approved === undefined || this.pending !== ticket) {
      throw new Error('Installation unavailable')
    }
    const digest = approved.digest()
    let used = false
    return (manifest: Uint8Array, page: Uint8Array): boolean => {
      if (used || this.pending !== ticket) { return false }
      used = true
      if (!approved.same(this.current()) || this.pending !== ticket) { return false }
      const labels = readTexts(approved.generation, digest, approved.buildId, approved.sdkAbi,
        approved.theme, manifest, page)
      if (!approved.same(this.current()) || this.pending !== ticket) { return false }
      this.pending = undefined
      this.generation = approved.generation
      this.items = labels
      return true
    }
  }

  withdraw(): void {
    this.pending = undefined
    this.items = []
  }

  get labels(): Label[] { return this.items.slice() }
  key(label: Label): string { return this.generation.toString() + '/' + label.reference.toString() }
}

@ComponentV2
export struct TextPage {
  @Param @Require texts: Texts

  build() {
    Scroll() {
      Column() {
        ForEach(this.texts.labels, (label: Label) => {
          Text(label.value)
        }, (label: Label) => this.texts.key(label))
      }
    }
  }
}
