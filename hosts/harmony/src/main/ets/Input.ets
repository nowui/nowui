import { UIContext } from '@ohos.arkui.UIContext'
import { InputBinding, readInput } from 'libnowui_harmony.so'
import { Installation } from './Texts'

function complete(value: string): boolean {
  for (let i = 0; i < value.length; ++i) {
    const unit = value.charCodeAt(i)
    if (unit < 0xd800 || unit > 0xdfff) { continue }
    if (unit > 0xdbff || ++i >= value.length) { return false }
    const low = value.charCodeAt(i)
    if (low < 0xdc00 || low > 0xdfff) { return false }
  }
  return true
}

// 仅本次展示。离场或失效后即使同窗、同安装也不能重新接管。
@ObservedV2
export class InputMount {
  readonly binding: InputBinding
  readonly epoch: string
  @Trace private shown: boolean = false
  @Trace private interactive: boolean = true
  @Trace private confirmed: string = ''
  private current?: (context?: UIContext) => boolean
  private foreground?: () => boolean
  private checking: boolean = false

  constructor(record: Installation, manifest: Uint8Array, page: Uint8Array, epoch: bigint,
    current: (context?: UIContext) => boolean, foreground: () => boolean) {
    this.epoch = record.generation.toString() + '/' + epoch.toString() + '/'
    this.binding = readInput(record.generation, record.digest(), record.buildId,
      record.sdkAbi, record.theme, manifest, page)
    this.current = current
    this.foreground = foreground
  }

  get live(): boolean { return this.current !== undefined }
  get visible(): boolean { return this.shown }
  get enabled(): boolean { return this.interactive }
  get echo(): string { return this.confirmed }

  interaction(): void {
    const active = this.foreground?.() === true
    if (!this.live || active === this.interactive) { return }
    // 后台只暂停交互。若同一次核验内又回前台，等原事件退出后再核安装。
    if (!active) { this.interactive = false; return }
    if (this.checking) { return }
    this.checking = true
    try {
      this.interactive = this.check() && this.foreground?.() === true
    } finally {
      this.checking = false
    }
  }

  attach(context: UIContext): boolean {
    if (!this.live || this.visible || this.checking) { return false }
    this.checking = true
    try {
      if (!this.check(context)) { return false }
      this.shown = true
      if (!this.check(context)) { return false }
    } finally {
      this.checking = false
    }
    if (!this.enabled) { this.interaction() }
    return this.live
  }

  private check(context?: UIContext): boolean {
    try {
      if (this.current?.(context) && this.live) { return true }
      this.stop()
      return false
    } catch (error) {
      this.stop()
      throw error as Error
    }
  }

  changed(context: UIContext, value: string, preview?: PreviewText): void {
    if (!this.visible || !this.enabled || !this.live) { return }
    if (this.checking) { this.stop(); return }
    this.checking = true
    try {
      // 已核的无预览标记为 -1。缺省、空串配合法起点等均未证明组字结束。
      if (!this.check(context) || !this.enabled || preview?.offset !== -1 || preview.value !== '' ||
        !complete(value) || value === this.echo) { return }
      const previous = this.confirmed
      this.confirmed = value
      if (this.check(context) && !this.enabled) { this.confirmed = previous }
    } finally {
      this.checking = false
      if (!this.enabled) { this.interaction() }
    }
  }

  stop(): void {
    this.current = undefined
    this.foreground = undefined
    this.interactive = false
    this.shown = false
    this.confirmed = ''
  }
}

@ComponentV2
export struct InputPage {
  @Param @Require @Once mount: InputMount
  private original?: InputMount

  aboutToAppear(): void {
    if (this.original) { return }
    const field = this.mount
    this.original = field
    if (!field.attach(this.getUIContext())) { this.original = undefined }
  }

  aboutToDisappear(): void {
    this.original?.stop()
    this.original = undefined
  }

  private callback(field: InputMount): EditableTextOnChangeCallback {
    return (value: string, preview?: PreviewText): void => {
      if (this.original === field && this.mount === field && field.live) {
        field.changed(this.getUIContext(), value, preview)
      }
    }
  }

  build() {
    Column() {
      if (this.original === this.mount && this.mount.visible) {
        TextInput()
          .id(this.mount.epoch + this.mount.binding.input.toString())
          .accessibilityText(this.mount.binding.label)
          .enabled(this.mount.enabled)
          .enablePreviewText(true)
          .onChange(this.callback(this.mount))
        Text(this.mount.echo).id(this.mount.epoch + this.mount.binding.echo.toString())
      }
    }
  }
}
