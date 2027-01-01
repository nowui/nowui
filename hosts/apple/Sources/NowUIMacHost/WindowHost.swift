#if os(macOS)
import AppKit
import CNowUI

/// 同窗所有根和控件共享一个释放点，换根不能提前销毁仍在使用的通道。
final class ControlLifetime: Sendable {
    let channel: Channel

    init(_ channel: Channel) {
        self.channel = channel
    }

    deinit {
        Task { @MainActor [channel] in channel.controlReleased() }
    }
}

private final class Editor: NSTextView {
    var lifetime: ControlLifetime?
}

/// 受信宿主在主线程管理窗口。首次挂载为空白编辑器。
@MainActor
public final class WindowHost: NSObject, NSWindowDelegate, NSTextViewDelegate {
    public final class Decision {
        fileprivate init() {}
    }

    let controller: NSWindowController
    private(set) weak var editor: NSTextView?
    let menu = NSMenu()
    let channel: Channel
    private var lifetime: ControlLifetime?
    private let installation: @MainActor () -> TextInstallation?
    private var mounting = false
    private var state: StatePage?
    private var cancelled = false
    public private(set) var dirty = false
    public private(set) var closed = false
    public private(set) var decision: Decision?

    public init(windowID: UInt64, generation: UInt64, frame: NSRect,
                slots: UInt32, bytes: UInt32,
                installation: @escaping @MainActor () -> TextInstallation? = { nil }) throws {
        self.installation = installation
        let target = NowuiTarget(window: windowID, generation: generation)
        channel = try Channel(target: target, slots: slots, bytes: bytes)
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable],
                              backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.isExcludedFromWindowsMenu = true
        controller = NSWindowController(window: window)
        super.init()
        let view = Editor(frame: NSRect(origin: .zero, size: frame.size))
        lifetime = ControlLifetime(channel)
        view.lifetime = lifetime
        view.delegate = self
        editor = view
        window.contentView = view
        window.delegate = self
        menu.autoenablesItems = false
        menu.addItem(withTitle: "全选", action: #selector(selectEditor), keyEquivalent: "").target = self
        _ = focus()
    }

    /// 只接受原生准入核过的单页静态正文。失败保留原内容和未提交编辑。
    public func mountTexts(manifest: [UInt8], page: [UInt8]) throws {
        guard !mounting, !closed, !dirty, state == nil, let lifetime, let window = controller.window,
              editor?.hasMarkedText() != true else { throw TextFailure.unavailable }
        mounting = true
        defer { mounting = false }
        let original = window.contentView
        func current() -> TextInstallation? {
            let record = installation()
            guard !closed, !dirty, controller.window === window, window.contentView === original,
                  editor?.hasMarkedText() != true else { return nil }
            return record
        }
        guard let approved = current() else { throw TextFailure.unavailable }
        let root = try StaticRoot.read(manifest, page, approved, current, lifetime)
        guard current() == approved else { throw TextFailure.unavailable }
        editor?.delegate = nil
        editor = nil
        menu.removeAllItems()
        window.contentView = root
    }

    /// 每个展示期重新挂载。宿主核准当前展示与测量环境，失效时立即调用 endState。
    public func mountState(manifest: [UInt8], page: [UInt8], display: UInt64, gap: CGFloat,
                           environment: @escaping @MainActor () -> UInt64?,
                           report: @escaping @MainActor (Error) -> Void) throws {
        guard !mounting, !closed, !dirty, state == nil, let lifetime, let window = controller.window,
              editor?.hasMarkedText() != true else { throw TextFailure.unavailable }
        mounting = true
        defer { mounting = false }
        cancelled = false
        guard let approved = installation(), !cancelled, !closed else { throw TextFailure.unavailable }
        let candidate = try StatePage(window: window, lifetime: lifetime, display: display, gap: gap,
            manifest: manifest, page: page, approval: approved, report: report) { [weak self, weak window] in
            guard let self, !closed, let window, let revision = environment(), installation() == approved, !cancelled,
                  !closed, !dirty, controller.window === window,
                  editor?.hasMarkedText() != true else { return nil }
            return revision
        }
        state = candidate
        do {
            try candidate.render()
            guard !closed, state === candidate else { throw TextFailure.unavailable }
        } catch {
            candidate.close()
            state = nil
            throw error
        }
        editor?.delegate = nil
        editor = nil
        menu.removeAllItems()
    }

    /// 同一展示期内变更宽度、字体或测量环境时，以新挂载恢复已确认值。
    public func refreshState() throws {
        guard !closed, !mounting, let state, !state.rendering else { throw TextFailure.unavailable }
        do { try state.render() }
        catch {
            state.root?.suspend()
            throw error
        }
    }

    public func windowDidResize(_ notification: Notification) {
        guard let state, !mounting, !state.rendering, let window = controller.window,
              notification.object as? NSWindow === window else { return }
        do { try refreshState() }
        catch { if self.state === state { state.report(error) } }
    }

    public func endState() {
        cancelled = true
        let previous = state
        state = nil
        previous?.close()
    }

    @discardableResult
    public func focus() -> Bool {
        guard !closed, let window = controller.window, let editor, editor.window === window else { return false }
        return window.makeFirstResponder(editor) && window.firstResponder === editor
    }

    @objc private func selectEditor(_ item: NSMenuItem) {
        guard !closed, item.menu === menu, let editor, controller.window?.firstResponder === editor else { return }
        editor.selectAll(item)
    }

    public func textDidChange(_ notification: Notification) {
        guard !closed, let editor, notification.object as? NSTextView === editor else { return }
        dirty = true
        decision = nil
    }

    public func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard !closed, sender === controller.window else { return false }
        if dirty { decision = Decision() }
        return !dirty
    }

    /// 未保存时仅产生决定票。上层负责提示，后续编辑会使旧决定失效。
    public func requestClose() {
        guard !closed, let window = controller.window, windowShouldClose(window) else { return }
        window.close()
    }

    @discardableResult
    public func resolve(_ request: Decision, discard: Bool) -> Bool {
        guard !closed, decision === request, dirty, let window = controller.window else { return false }
        decision = nil
        if discard {
            dirty = false
            window.close()
        }
        return true
    }

    public func windowWillClose(_ notification: Notification) {
        guard !closed, let window = controller.window, notification.object as? NSWindow === window else { return }
        closed = true
        decision = nil
        endState()
        channel.stop()
        menu.removeAllItems()
        window.makeFirstResponder(nil)
        editor?.breakUndoCoalescing()
        editor?.delegate = nil
        window.contentView = nil
        window.delegate = nil
        controller.window = nil
        lifetime = nil
    }
}
#endif
