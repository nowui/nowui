import AppKit
import CNowUI

/// 编辑器只持有本窗通道。将最终释放转交给分配线程，不等待下一个事件或固定延时。
private final class Editor: NSTextView {
    var channel: Channel?

    deinit {
        if let channel {
            Task { @MainActor in channel.controlReleased() }
        }
    }
}

/// 受信宿主在主线程管理窗口。首次挂载为空白编辑器，不接收页面字节或外来标签。
@MainActor
public final class WindowHost: NSObject, NSWindowDelegate, NSTextViewDelegate {
    public final class Decision {
        fileprivate init() {}
    }

    let controller: NSWindowController
    private(set) weak var editor: NSTextView?
    let menu = NSMenu()
    let channel: Channel
    public private(set) var dirty = false
    public private(set) var closed = false
    public private(set) var decision: Decision?

    public init(windowID: UInt64, generation: UInt64, frame: NSRect,
                slots: UInt32, bytes: UInt32) throws {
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
        view.channel = channel
        view.delegate = self
        editor = view
        window.contentView = view
        window.delegate = self
        menu.autoenablesItems = false
        menu.addItem(withTitle: "全选", action: #selector(selectEditor), keyEquivalent: "").target = self
        _ = focus()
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
        channel.stop()
        menu.removeAllItems()
        window.makeFirstResponder(nil)
        editor?.breakUndoCoalescing()
        editor?.delegate = nil
        window.contentView = nil
        window.delegate = nil
        controller.window = nil
    }
}
