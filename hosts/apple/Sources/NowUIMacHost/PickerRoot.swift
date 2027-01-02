#if os(macOS)
import AppKit
import CNowUI

/// 受信宿主交入本次选择和决定。修订只用于拒绝迟到，不能证明用户激活。
final class PickerRoot: NSStackView {
    final class Revision {
        fileprivate init() {}
    }

    let trigger = NSButton(title: "", target: nil, action: nil)
    let field = NSTextField(string: "")
    let exact = NSTextField(string: "")
    let accept = NSButton(title: String(localized: "确认"), target: nil, action: nil)
    let cancel = NSButton(title: String(localized: "取消"), target: nil, action: nil)
    private(set) var index: NowuiPickerIndex
    private(set) var value: String
    private(set) var revision = Revision()
    private var label: String
    private var lastValid: String?
    private var ready = false
    private var busy = false
    private var publishing = false
    private var owner: (@MainActor () -> Bool?)?
    private var lifetime: ControlLifetime?
    private var clock: Bool { index.kind == NOWUI_TIME_ONLY }
    var active: Bool { owner != nil }

    init(_ index: NowuiPickerIndex, _ page: [UInt8], _ lifetime: ControlLifetime,
         owner: @escaping @MainActor () -> Bool?) throws {
        self.index = index
        self.lifetime = lifetime
        self.owner = owner
        value = try index.initial.string(in: page)
        label = try index.label.string(in: page)
        super.init(frame: .zero)
        orientation = .vertical
        detachesHiddenViews = false
        trigger.identifier = .init(String(index.input))
        trigger.setAccessibilityLabel(label)
        trigger.title = value
        addArrangedSubview(trigger)
        field.usesSingleLineMode = true
        exact.usesSingleLineMode = true
        addArrangedSubview(field)
        if clock { addArrangedSubview(exact) }
        addArrangedSubview(accept)
        addArrangedSubview(cancel)
        endDraft()
    }

    required init?(coder: NSCoder) { nil }

    override func viewWillMove(toWindow other: NSWindow?) {
        if window != nil && window !== other { stop() }
        super.viewWillMove(toWindow: other)
    }

    override func willRemoveSubview(_ view: NSView) {
        if view === trigger || view === field || view === exact || view === accept || view === cancel { stop() }
        super.willRemoveSubview(view)
    }

    func stop() {
        guard active else { return }
        owner = nil
        lifetime = nil
        index = .init()
        label = ""
        value = ""
        clear()
    }

    private func clear() {
        isHidden = true
        trigger.title = ""
        trigger.identifier = nil
        trigger.isEnabled = false
        trigger.setAccessibilityLabel(nil)
        endDraft()
    }

    // AppKit 的属性写入可以同步撤展。外层剩余的写入不能在旧控件上留下值。
    private func finish(_ prior: Bool = false) {
        if !active { clear() }
        busy = prior
    }

    private func endDraft() {
        revision = Revision()
        lastValid = nil
        ready = false
        accept.isEnabled = false
        field.stringValue = ""
        exact.stringValue = ""
        for view in [field, exact, accept, cancel] as [NSView] { view.isHidden = true }
    }

    private func current(_ source: Revision) -> Bool {
        guard let allowed = owner?(), active, lifetime?.channel.stopped == false,
              let window, window.contentView === self, !isHidden, trigger.isEnabled,
              trigger.identifier?.rawValue == String(index.input), trigger.title == value,
              trigger.accessibilityLabel()?.utf8.elementsEqual(label.utf8) == true,
              trigger.superview === self, !trigger.isHidden else { stop(); return false }
        return allowed && source === revision
    }

    private func valid(_ text: String) -> Bool {
        guard text.utf8.count == (clock ? 15 : 10) else { return false }
        return nowui_check_picker_value(index.kind, Array(text.utf8), UInt32(text.utf8.count)) == NOWUI_OK
    }

    private func shown(_ text: String) -> String { clock ? String(text.prefix(5)) : text }

    private func matches(_ text: String) -> Bool {
        func attached(_ view: NSControl) -> Bool {
            view.superview === self && view.window === window && !view.isHidden && view.isEnabled
        }
        return attached(field) && attached(cancel) && field.currentEditor() == nil
            && field.stringValue == shown(text)
            && (!clock || (attached(exact) && exact.currentEditor() == nil && exact.stringValue == text))
    }

    func begin(from source: Revision) -> Bool {
        guard active, !busy, lastValid == nil else { return false }
        busy = true
        defer { finish() }
        guard current(source) else { return false }
        revision = Revision()
        let opening = revision
        lastValid = value
        field.stringValue = shown(value)
        if clock { exact.stringValue = value }
        field.isHidden = false
        exact.isHidden = !clock
        accept.isHidden = false
        cancel.isHidden = false
        // 建立控件时也可能收到同值回填。旧流程不能把已结束的草稿重新显示。
        ready = true
        accept.isEnabled = true
        guard current(opening), matches(value) else { endDraft(); return false }
        return true
    }

    /// 时分只覆盖前五位。完整钟点须明确交足六位小数，不能靠补零推断。
    func edit(_ sender: NSTextField, from source: Revision) -> Bool {
        guard active, !busy, let lastValid, sender === field || (clock && sender === exact) else { return false }
        busy = true
        defer { finish() }
        let raw = sender.stringValue
        guard current(source) else { return false }
        revision = Revision()
        let editing = revision
        ready = false
        accept.isEnabled = false
        guard editing === revision, sender.currentEditor() == nil, sender.stringValue == raw else { return false }
        let minute = clock && sender === field
        if minute && raw.utf8.count != 5 { return false }
        let next = minute ? raw + lastValid.dropFirst(5) : raw
        guard valid(next) else { return false }
        self.lastValid = next
        if minute { exact.stringValue = next }
        else if clock { field.stringValue = shown(next) }
        ready = current(editing) && matches(next)
        accept.isEnabled = ready
        return ready && editing === revision
    }

    func discard(_ source: Revision) -> Bool {
        guard active, !busy, lastValid != nil else { return false }
        busy = true
        defer { finish() }
        guard current(source) else { return false }
        endDraft()
        return true
    }

    /// 返回本次决定是否完成。通道收件后仍要核权。写入之后撤展不重发原决定。
    func confirm(_ source: Revision) throws -> Bool {
        guard active, !busy, let next = lastValid, let channel = lifetime?.channel else { return false }
        busy = true
        defer { finish() }
        func allowed() -> Bool {
            current(source) && ready && !accept.isHidden && accept.isEnabled && matches(next)
        }
        guard allowed() else { return false }
        defer { if source === revision { endDraft() } }
        if next == value { return true }
        try channel.pickerChange(index, next)
        guard allowed() else { return false }
        value = next
        trigger.title = next
        _ = current(source)
        return true
    }

    /// 同文回填也是新修订。核权时到达的回填先撤销原草稿，不产生用户事件。
    func publish(_ next: String) -> Bool {
        guard active, !publishing, valid(next) else { return false }
        let prior = busy
        publishing = true
        busy = true
        defer {
            finish(prior)
            publishing = false
        }
        guard current(revision) else { return false }
        endDraft()
        guard current(revision) else { return false }
        value = next
        trigger.title = next
        return current(revision)
    }
}
#endif
