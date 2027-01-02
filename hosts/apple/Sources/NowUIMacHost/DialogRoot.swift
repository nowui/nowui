#if os(macOS)
import AppKit
import CNowUI

/// 每次打开创建独立的一层。原控件与修订只用于核对归属，不能证明用户激活。
final class DialogRoot: NSStackView {
    final class Revision {
        fileprivate init() {}
    }

    final class Recovery {
        fileprivate init() {}
    }

    final class Panel: NSStackView {
        private static let confirmTitle = String(localized: "确认")
        private static let cancelTitle = String(localized: "取消")
        let heading = NSTextField(wrappingLabelWithString: "")
        let body = NSTextField(wrappingLabelWithString: "")
        let confirm = NSButton(title: Panel.confirmTitle, target: nil, action: nil)
        let cancel = NSButton(title: Panel.cancelTitle, target: nil, action: nil)

        fileprivate init(_ title: String, _ text: String) {
            super.init(frame: .zero)
            orientation = .vertical
            heading.stringValue = title
            body.stringValue = text
            for item in [heading, body, confirm, cancel] as [NSView] { addArrangedSubview(item) }
        }
        required init?(coder: NSCoder) { nil }

        override func willRemoveSubview(_ view: NSView) {
            if view === heading || view === body || view === confirm || view === cancel {
                (superview as? DialogRoot)?.stop()
            }
            super.willRemoveSubview(view)
        }

        fileprivate func matches(_ title: String, _ text: String) -> Bool {
            [heading, body, confirm, cancel].allSatisfy {
                $0.superview === self && !$0.isHidden && $0.isEnabled
            } && heading.stringValue.utf8.elementsEqual(title.utf8)
                && body.stringValue.utf8.elementsEqual(text.utf8)
                && confirm.title == Panel.confirmTitle && cancel.title == Panel.cancelTitle
                && confirm.target == nil && confirm.action == nil && cancel.target == nil && cancel.action == nil
        }

        fileprivate func clear() {
            isHidden = true
            confirm.isEnabled = false
            cancel.isEnabled = false
            heading.stringValue = ""
            body.stringValue = ""
        }
    }

    let trigger = NSButton(title: "", target: nil, action: nil)
    let output = NSTextField(wrappingLabelWithString: "")
    private(set) var index: NowuiDialogIndex
    private(set) var revision = Revision()
    private(set) var panel: Panel?
    private weak var focusOwner: Panel?
    private var recovery: Recovery?
    private var caption, title, text, result, value: String
    private var owner: (@MainActor () -> Bool?)?
    private var lifetime: ControlLifetime?
    private var busy = false
    var active: Bool { owner != nil }

    init(_ index: NowuiDialogIndex, _ page: [UInt8], _ lifetime: ControlLifetime,
         owner: @escaping @MainActor () -> Bool?) throws {
        self.index = index
        self.lifetime = lifetime
        self.owner = owner
        caption = try index.caption.string(in: page)
        title = try index.title.string(in: page)
        text = try index.body.string(in: page)
        result = try index.initial.string(in: page)
        value = try index.value.string(in: page)
        super.init(frame: .zero)
        orientation = .vertical
        trigger.title = caption
        output.stringValue = result
        addArrangedSubview(trigger)
        addArrangedSubview(output)
    }
    required init?(coder: NSCoder) { nil }

    override func viewWillMove(toWindow other: NSWindow?) {
        if window != nil && window !== other { stop() }
        super.viewWillMove(toWindow: other)
    }

    override func willRemoveSubview(_ view: NSView) {
        if view === trigger || view === output || view === panel { stop() }
        super.willRemoveSubview(view)
    }

    func stop() {
        guard active else { return }
        owner = nil
        focusChanged()
        lifetime = nil
        revision = Revision()
        index = .init()
        caption = ""
        title = ""
        text = ""
        result = ""
        value = ""
        clear()
    }

    private func clear() {
        isHidden = true
        trigger.title = ""
        trigger.isEnabled = false
        output.stringValue = ""
        panel?.clear()
        panel = nil
    }

    private func current() -> Bool {
        guard let allowed = owner?(), active, let channel = lifetime?.channel, !channel.stopped,
              let window, window.contentView === self, !isHidden,
              trigger.superview === self, output.superview === self,
              trigger.target == nil, trigger.action == nil,
              !trigger.isHidden, !output.isHidden, trigger.isEnabled == (panel == nil),
              trigger.title.utf8.elementsEqual(caption.utf8),
              output.stringValue.utf8.elementsEqual(result.utf8)
        else { stop(); return false }
        if let panel {
            guard panel.window === window, panel.superview === self, !panel.isHidden,
                  panel.matches(title, text)
            else { stop(); return false }
        }
        return allowed && window.attachedSheet == nil
    }

    private func send(_ source: UInt32) throws -> Bool {
        guard current(), let channel = lifetime?.channel else { return false }
        _ = try channel.click(source: UInt64(source), mount: index.mount,
                              micros: Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000))
        guard current() else { stop(); return false }
        return true
    }

    func begin(_ source: Revision) throws -> Panel? {
        guard active, !busy, panel == nil, revision === source else { return nil }
        busy = true
        defer {
            if !active { clear() }
            busy = false
        }
        guard try send(index.event) else { return nil }
        focusChanged()
        let next = Panel(title, text)
        revision = Revision()
        panel = next
        // 打开后发生的转焦也应撤销本轮回焦，退场时不能重新取得资格。
        focusOwner = next
        trigger.isEnabled = false
        addArrangedSubview(next)
        guard current(), panel === next else {
            next.clear()
            stop()
            return nil
        }
        return next
    }

    func decide(_ sender: NSButton, in original: Panel) throws -> Bool {
        guard active, !busy, panel === original,
              sender === original.confirm || sender === original.cancel else { return false }
        busy = true
        defer {
            if !active { clear() }
            busy = false
        }
        let confirm = sender === original.confirm
        guard try send(confirm ? index.confirm : index.cancel) else { return false }
        if confirm {
            result = value
            output.stringValue = result
            guard current(), panel === original else { stop(); return false }
        }
        panel = nil
        original.removeFromSuperview()
        original.clear()
        revision = Revision()
        trigger.isEnabled = true
        guard current(), original.window == nil, original.superview == nil else { stop(); return false }
        return true
    }

    func focusChanged() {
        focusOwner = nil
        recovery = nil
    }

    // 同一挂载真实离窗的一层才能提交退场。保留上一轮对象也不能代下一轮确认。
    func closed(_ original: Panel) -> Recovery? {
        guard active, !busy, panel == nil, focusOwner === original else { return nil }
        busy = true
        defer { busy = false; focusOwner = nil }
        guard current(), focusOwner === original, original.superview == nil, original.window == nil
        else { return nil }
        let request = Recovery()
        recovery = request
        return request
    }

    // 只核原触发者归属。窗口未显示或非 key 时，宿主不得据此执行回焦。
    func origin(_ request: Recovery) -> NSButton? {
        guard active, !busy, panel == nil, recovery === request else { return nil }
        busy = true
        defer { busy = false; recovery = nil }
        guard current(), recovery === request, trigger.window === window else { return nil }
        return trigger
    }
}
#endif
