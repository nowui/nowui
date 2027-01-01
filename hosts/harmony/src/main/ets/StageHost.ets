import window from '@ohos.window'
import { UIContext } from '@ohos.arkui.UIContext'
import { Installation, Texts } from './Texts'
import { InputMount } from './Input'

export class Metrics {
  readonly id: number
  readonly display: number
  readonly width: number
  readonly height: number
  readonly vpPerPx: number
  readonly status: window.WindowStatusType

  constructor(win: window.Window) {
    const properties = win.getWindowProperties()
    const ui = win.getUIContext()
    const display = properties.displayId
    if (display === undefined) {
      throw new Error('Unknown display')
    }
    this.id = properties.id
    this.display = display
    this.status = win.getWindowStatus()
    this.vpPerPx = ui.px2vp(1)
    this.width = ui.px2vp(properties.windowRect.width)
    this.height = ui.px2vp(properties.windowRect.height)
    if (!Number.isFinite(this.vpPerPx) || this.vpPerPx <= 0 ||
      !Number.isFinite(this.width) || this.width <= 0 ||
      !Number.isFinite(this.height) || this.height <= 0) {
      throw new Error('Invalid viewport')
    }
  }

  same(next: Metrics): boolean {
    return this.id === next.id && this.display === next.display && this.status === next.status &&
      this.vpPerPx === next.vpPerPx && this.width === next.width && this.height === next.height
  }
}

enum Phase { Initial, Starting, Active, Closed }

// 一个主窗只接入一次。应用状态只约束交互，不代替本窗可见通知。
export class StageHost {
  readonly texts: Texts
  private readonly installed: () => Installation | undefined
  private ui?: UIContext
  private instance: number = -1
  private windowId: number = -1
  private editor?: InputMount
  private epoch: bigint = 0n
  private foreground: boolean = false
  private readonly stage: window.WindowStage
  private readonly win: window.Window
  private readonly publish: (visible: boolean, dimensions: Metrics) => void
  private removals: Array<() => void> = []
  private phase: Phase = Phase.Initial
  private visible: boolean = false
  private last?: Metrics
  private presented: boolean = false
  private periods: number = 0

  private get bound(): boolean { return this.phase === Phase.Active }
  private get closed(): boolean { return this.phase === Phase.Closed }
  get presentations(): number { return this.periods }
  get canInteract(): boolean { return this.foreground && this.current() }

  application(active: boolean): void {
    if (this.foreground === active) { return }
    this.foreground = active
    this.editor?.interaction()
  }

  private sameUI(ui: UIContext): boolean {
    return this.ui !== undefined && this.ui.isAvailable() && ui.isAvailable() &&
      this.instance >= 0 && this.instance === ui.getId() &&
      ui.getWindowId() === this.windowId
  }

  withdraw(): void {
    this.epoch++
    const editor = this.editor
    this.editor = undefined
    editor?.stop()
    this.texts.withdraw()
  }

  beginInput(): (manifest: Uint8Array, page: Uint8Array) => InputMount | undefined {
    if (!this.canInteract || this.editor?.live) { throw new Error('Unavailable window') }
    const epoch = ++this.epoch
    const approved = this.installed()
    if (!approved || !this.canInteract || this.epoch !== epoch) { throw new Error('Installation unavailable') }
    const current = (): boolean => this.epoch === epoch && this.current() &&
      approved.same(this.installed()) && this.current() && this.epoch === epoch
    let used = false
    return (manifest: Uint8Array, page: Uint8Array): InputMount | undefined => {
      if (used) { return undefined }
      used = true
      if (!current() || !this.foreground) { return undefined }
      const editor = new InputMount(approved, manifest, page, epoch,
        (ui?: UIContext): boolean => current() && (!ui || this.sameUI(ui)) && this.editor === editor,
        (): boolean => this.foreground)
      if (!current() || !this.foreground) { return undefined }
      this.editor = editor
      try {
        this.texts.withdraw()
        if (current() && this.foreground && this.editor === editor && editor.live) { return editor }
        editor.stop()
        return undefined
      } catch (error) {
        editor.stop()
        throw error as Error
      }
    }
  }

  private current(): boolean {
    if (!this.bound || !this.presented) { return false }
    try {
      if (this.stage.getMainWindowSync() !== this.win || !this.sameUI(this.win.getUIContext())) {
        this.close(this.stage)
        return false
      }
      return this.win.isWindowShowing()
    } catch (error) {
      this.close(this.stage)
      throw error as Error
    }
  }

  private visibility = (value: boolean): void => {
    if (this.closed) { return }
    this.visible = value
    this.update()
  }

  private event = (kind: window.WindowEventType): void => {
    if (this.closed) { return }
    if (kind === window.WindowEventType.WINDOW_DESTROYED) {
      this.close(this.stage)
    } else if (kind === window.WindowEventType.WINDOW_HIDDEN) {
      this.visibility(false)
    } else if (kind === window.WindowEventType.WINDOW_SHOWN) {
      this.update()
    }
  }

  private update = (): void => {
    if (!this.bound) { return }
    try {
      if (this.stage.getMainWindowSync() !== this.win || !this.sameUI(this.win.getUIContext())) {
        this.close(this.stage)
        return
      }
      const next = new Metrics(this.win)
      const visible = this.visible && this.win.isWindowShowing()
      if (this.last?.same(next) && this.presented === visible) { return }
      this.last = next
      if (visible && !this.presented) { this.periods++ }
      this.presented = visible
      if (!visible) { this.withdraw() }
      if (this.bound) { this.publish(visible, next) }
    } catch (error) {
      this.close(this.stage)
      throw error as Error
    }
  }

  constructor(stage: window.WindowStage, installed: () => Installation | undefined,
    publish: (visible: boolean, dimensions: Metrics) => void) {
    this.stage = stage
    this.installed = installed
    this.win = stage.getMainWindowSync()
    this.publish = publish
    this.texts = new Texts((): Installation | undefined => {
      if (!this.current() || this.editor?.live) { return undefined }
      const record = installed()
      return this.current() && !this.editor?.live ? record : undefined
    })
  }

  // 由本 Stage 的内容加载完成回调调用。销毁先于加载完成时禁止重挂。
  start(): boolean {
    if (this.phase !== Phase.Initial) { return false }
    this.phase = Phase.Starting
    const win = this.win
    try {
      this.ui = win.getUIContext()
      this.instance = this.ui.getId()
      this.windowId = win.getWindowProperties().id
      if (!this.sameUI(this.ui)) { throw new Error('Invalid window context') }
      const observer = this.ui.getUIObserver()
      win.on('windowSizeChange', this.update)
      this.removals.push(() => win.off('windowSizeChange', this.update))
      win.on('displayIdChange', this.update)
      this.removals.push(() => win.off('displayIdChange', this.update))
      win.on('windowStatusChange', this.update)
      this.removals.push(() => win.off('windowStatusChange', this.update))
      observer.on('densityUpdate', this.update)
      this.removals.push(() => observer.off('densityUpdate', this.update))
      win.on('windowEvent', this.event)
      this.removals.push(() => win.off('windowEvent', this.event))
      win.on('windowVisibilityChange', this.visibility)
      this.removals.push(() => win.off('windowVisibilityChange', this.visibility))
      if (this.closed) {
        this.close(this.stage)
        return false
      }
      this.phase = Phase.Active
      this.update()
      return this.bound
    } catch (error) {
      this.close(this.stage)
      throw error as Error
    }
  }

  close(stage: window.WindowStage): void {
    if (stage !== this.stage) { return }
    if (!this.closed) {
      this.phase = Phase.Closed
      this.withdraw()
      this.ui = undefined
    }
    const pending = this.removals
    this.removals = []
    for (let i = pending.length - 1; i >= 0; i--) {
      const remove = pending[i]
      try { remove() } catch {
        this.removals.push(remove)
      }
    }
    if (this.removals.length > 0) { throw new Error('Listener removal incomplete') }
  }
}
