#if os(macOS)
import AppKit
import CNowUI

private final class SwitchField: NSSwitch {
    var lifetime: ControlLifetime?
}

/// 每次确认换一个目标对象。晚到的动作仍属于派发时的原帧，即使布尔值又变回原值。
@MainActor
private final class SwitchAction: NSObject {
    weak var root: SwitchRoot?
    init(_ root: SwitchRoot) { self.root = root }

    @objc func changed(_ sender: NSSwitch) {
        root?.changed(sender, from: self)
    }
}

final class SwitchRoot: NSView {
    let control: NSSwitch
    private let channel: Channel
    private var handle: OpaquePointer?
    private var last: NowuiSwitchFrame
    private var name: String
    private var action: SwitchAction?
    private var applying = false
    private var authorized: (@MainActor () -> Bool)?
    private var report: (@MainActor (Error) -> Void)?

    init(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation, _ lifetime: ControlLifetime,
         display: UInt64, mount: UInt64, report: @escaping @MainActor (Error) -> Void,
         authorized: @escaping @MainActor () -> Bool) throws {
        var first = NowuiSwitchFrame()
        first.installation = approved.record
        first.target = lifetime.channel.target
        first.display = display
        first.mount = mount
        let opened = try lifetime.channel.openSwitch(manifest, page, frame: &first)
        let start = Int(first.label.offset)
        let end = start + Int(first.label.length)
        guard end <= page.count, let text = String(bytes: page[start..<end], encoding: .utf8) else {
            nowui_switch_release(opened)
            throw TextFailure.invalid
        }
        let field = SwitchField()
        field.lifetime = lifetime
        field.isEnabled = false
        control = field
        name = text
        channel = lifetime.channel
        handle = opened
        last = first
        self.authorized = authorized
        self.report = report
        super.init(frame: .zero)
        field.identifier = .init(String(first.input))
        field.setAccessibilityLabel(text)
        field.translatesAutoresizingMaskIntoConstraints = false
        addSubview(field)
        NSLayoutConstraint.activate([
            field.centerXAnchor.constraint(equalTo: centerXAnchor),
            field.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
    }

    required init?(coder: NSCoder) { nil }

    isolated deinit {
        if let handle { nowui_switch_release(handle) }
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window != nil && newWindow !== window { stop() }
        super.viewWillMove(toWindow: newWindow)
    }

    override func willRemoveSubview(_ subview: NSView) {
        if subview === control { stop() }
        super.willRemoveSubview(subview)
    }

    func stop() {
        guard let original = handle else { return }
        handle = nil
        authorized = nil
        report = nil
        action = nil
        nowui_switch_release(original)
        clear()
    }

    private func clear() {
        control.action = nil
        control.target = nil
        isHidden = true
        control.isEnabled = false
        control.state = .off
        control.identifier = nil
        control.setAccessibilityLabel(nil)
        name = ""
    }

    private func current() throws -> OpaquePointer {
        guard let window, window.contentView === self, authorized?() == true,
              self.window === window, window.contentView === self, !isHidden,
              control.superview === self, control.window === window, !control.isHidden,
              control.identifier?.rawValue == String(last.input),
              control.accessibilityLabel()?.utf8.elementsEqual(name.utf8) == true,
              let handle else { throw TextFailure.unavailable }
        return handle
    }

    func start() throws { try apply(nil) }
    func publish(_ checked: Bool) throws { try apply(checked) }

    fileprivate func changed(_ sender: NSSwitch, from source: SwitchAction) {
        guard sender === control, !applying, handle != nil else { return }
        do {
            let state = sender.state
            guard state == .off || state == .on else { throw TextFailure.invalid }
            try apply(state == .on, from: source)
        } catch {
            let notify = report
            stop()
            notify?(error)
        }
    }

    private func apply(_ value: Bool?, from source: SwitchAction? = nil) throws {
        guard !applying else { throw TextFailure.unavailable }
        applying = true
        defer {
            // 控件属性更新期间可同步撤销挂载。后续属性写入也不能让它恢复可用。
            if handle == nil { clear() }
            applying = false
        }
        do {
            var frame = last
            let original = try current()
            if let value {
                if let source {
                    // sendAction 可直接投递给禁用控件，旧目标也可能被外部保留。
                    guard action === source, frame.disabled == 0 else {
                        control.state = frame.checked == 1 ? .on : .off
                        if frame.disabled != 0 { control.isEnabled = false }
                        return
                    }
                    guard control.isEnabled, control.target === source,
                          control.action == #selector(SwitchAction.changed(_:)),
                          control.state == (value ? .on : .off), handle == original
                    else { throw TextFailure.unavailable }
                    guard value != (frame.checked == 1) else { return }
                }
                try channel.proposeSwitch(original, frame: &frame, checked: value, user: source != nil)
            }
            guard frame.checked <= 1, frame.disabled <= 1 else { throw TextFailure.invalid }
            let next = SwitchAction(self)
            let selector = #selector(SwitchAction.changed(_:))
            let state: NSControl.StateValue = frame.checked == 1 ? .on : .off
            let enabled = frame.disabled == 0
            control.action = nil
            control.target = nil
            if control.state != state { control.state = state }
            if control.isEnabled != enabled { control.isEnabled = enabled }
            control.target = next
            control.action = selector
            layoutSubtreeIfNeeded()
            guard try current() == original, control.target === next, control.action == selector,
                  control.state == state, control.isEnabled == enabled,
                  !control.frame.isEmpty, bounds.contains(control.frame), handle == original
            else { throw TextFailure.unavailable }
            try channel.confirmSwitch(original, frame: frame)
            last = frame
            action = next
        } catch {
            if source == nil { stop() }
            throw error
        }
    }
}
#endif
