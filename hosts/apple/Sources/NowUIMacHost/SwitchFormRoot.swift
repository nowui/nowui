#if os(macOS)
import AppKit
import CNowUI

/// 只消费受信宿主已分清的操作。草稿身份用于拒绝迟到与重放，不能证明用户激活。
final class SwitchFormRoot: NSStackView {
    final class Draft {
        let checked: Bool
        fileprivate init(_ checked: Bool) { self.checked = checked }
    }

    let caption = NSTextField(labelWithString: "")
    let toggle = NSSwitch()
    let button = NSButton(title: "", target: nil, action: nil)
    let echo = NSTextField(labelWithString: "")
    private(set) var index: NowuiSwitchFormIndex
    private(set) var draft: Draft
    private(set) var name: String
    private var label, title, shown, whenTrue, whenFalse: String
    private let lifetime: ControlLifetime
    private var owner: (@MainActor () -> WindowHost?)?
    private var edited: (@MainActor () -> Void)?
    private var busy = true
    var active: Bool { owner != nil }

    init(_ index: NowuiSwitchFormIndex, _ page: [UInt8], _ lifetime: ControlLifetime,
         edited: @escaping @MainActor () -> Void, owner: @escaping @MainActor () -> WindowHost?) throws {
        guard index.checked <= 1 else { throw TextFailure.invalid }
        self.index = index
        self.lifetime = lifetime
        self.edited = edited
        self.owner = owner
        draft = Draft(index.checked == 1)
        name = try index.name.string(in: page)
        label = try index.label.string(in: page)
        title = try index.title.string(in: page)
        shown = try index.initial.string(in: page)
        whenTrue = try index.when_true.string(in: page)
        whenFalse = try index.when_false.string(in: page)
        super.init(frame: .zero)
        orientation = .vertical
        alignment = .leading
        caption.identifier = .init(String(index.label.reference))
        caption.stringValue = label
        toggle.identifier = .init(String(index.input))
        toggle.setAccessibilityLabel(label)
        toggle.state = draft.checked ? .on : .off
        button.identifier = .init(String(index.button))
        button.title = title
        echo.identifier = .init(String(index.echo))
        echo.stringValue = shown
        for view in [caption, toggle, button, echo] as [NSView] { addArrangedSubview(view) }
    }

    required init?(coder: NSCoder) { nil }

    override func viewWillMove(toWindow other: NSWindow?) {
        if window != nil && window !== other { stop() }
        super.viewWillMove(toWindow: other)
    }

    override func willRemoveSubview(_ view: NSView) {
        if view === caption || view === toggle || view === button || view === echo { stop() }
        super.willRemoveSubview(view)
    }

    func stop() {
        guard active else { return }
        owner = nil
        edited = nil
        index = NowuiSwitchFormIndex()
        draft = Draft(false)
        name = ""
        label = ""
        title = ""
        shown = ""
        whenTrue = ""
        whenFalse = ""
        clear()
    }

    private func clear() {
        isHidden = true
        caption.stringValue = ""
        toggle.setAccessibilityLabel(nil)
        toggle.isEnabled = false
        toggle.state = .off
        button.isEnabled = false
        button.title = ""
        echo.stringValue = ""
        for view in [caption, toggle, button, echo] as [NSView] { view.identifier = nil }
    }

    private func matches(_ text: String) -> Bool {
        guard active, let window, window.contentView === self, !isHidden,
              !lifetime.channel.stopped else { return false }
        func matches(_ view: NSView, _ source: UInt32) -> Bool {
            view.window === window && view.superview === self && !view.isHidden
                && view.identifier?.rawValue == String(source)
        }
        return matches(caption, index.label.reference) && matches(toggle, index.input)
            && matches(button, index.button) && matches(echo, index.echo)
            && caption.stringValue.utf8.elementsEqual(label.utf8)
            && toggle.accessibilityLabel()?.utf8.elementsEqual(label.utf8) == true
            && toggle.isEnabled && button.isEnabled
            && button.title.utf8.elementsEqual(title.utf8) && echo.stringValue.utf8.elementsEqual(text.utf8)
            && active
    }

    func start() throws {
        guard matches(shown), toggle.state == (draft.checked ? .on : .off) else { throw TextFailure.unavailable }
        busy = false
    }

    private func current(_ original: Draft, checked: Bool, text: String) -> Bool {
        guard let host = owner?(), matches(text) else { stop(); return false }
        // 等待决定或动作已过期时，只还原原窗的开关。失权或换根则已在上面撤下。
        guard host.decision == nil, original === draft, toggle.state == (checked ? .on : .off) else {
            let saved: NSControl.StateValue = draft.checked ? .on : .off
            if toggle.state != saved { toggle.state = saved }
            if !active { clear() }
            return false
        }
        return true
    }

    func resumeEditing() {
        guard active else { return }
        // 继续编辑保留草稿值，决定之前和等待期间的快照均不能复用。
        draft = Draft(draft.checked)
        guard !busy else { return }
        busy = true
        defer { busy = false }
        _ = current(draft, checked: draft.checked, text: shown)
    }

    /// 只改本次挂载的字段。还没有给开关或按钮注册系统动作。
    func edit(_ sender: NSSwitch, from original: Draft) -> Bool {
        guard sender === toggle, active, !busy else { return false }
        busy = true
        defer { busy = false }
        let checked = sender.state == .on
        guard current(original, checked: checked, text: shown), checked != original.checked else { return false }
        draft = Draft(checked)
        edited?()
        return active
    }

    /// 仅在独立提交已经成立后调用。收发成功与原窗仍能交付分别核对。
    func submit(_ sender: NSButton, from original: Draft) throws -> UInt32? {
        guard sender === button, active, !busy else { return nil }
        busy = true
        defer {
            // 即使通道满，旧提交也不能重放。
            if draft === original { draft = Draft(original.checked) }
            if !active { clear() }
            busy = false
        }
        let checked = original.checked
        guard current(original, checked: checked, text: shown) else { return nil }
        try lifetime.channel.submitSwitchForm(index, checked: checked)
        guard current(original, checked: checked, text: shown) else { return nil }
        let next = checked ? whenTrue : whenFalse
        echo.stringValue = next
        guard current(original, checked: checked, text: next) else {
            if active { echo.stringValue = shown }
            return nil
        }
        shown = next
        return checked ? index.when_true.reference : index.when_false.reference
    }
}
#endif
