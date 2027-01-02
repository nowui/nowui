#if os(iOS)
import UIKit
import NowUITexts

private final class SwitchField: UISwitch {
    var lifetime: ControlLifetime?
}

/// UIControl 不持有目标。每帧另设目标，旧动作不能借同值回填后的新帧派发。
@MainActor
private final class SwitchAction: NSObject {
    weak var root: SwitchRoot?
    init(_ root: SwitchRoot) { self.root = root }

    @objc func changed(_ sender: UISwitch) {
        root?.changed(sender, from: self)
    }
}

final class SwitchRoot: UIStackView {
    private static let selector = #selector(SwitchAction.changed(_:))
    private let field = SwitchField()
    private var binding: SwitchBinding?
    private var action: SwitchAction?
    private var installed: (@MainActor () -> Bool)?
    private var visible: (@MainActor (Bool) -> Bool)?
    private var report: (@MainActor (Error) -> Void)?
    private(set) var applying = false
    var stopped: Bool { binding == nil }

    static func make(_ binding: SwitchBinding, _ lifetime: ControlLifetime,
                     _ report: @escaping @MainActor (Error) -> Void) -> SwitchRoot {
        let root = SwitchRoot()
        root.binding = binding
        root.report = report
        root.alignment = .center
        root.field.lifetime = lifetime
        root.field.isEnabled = false
        root.field.accessibilityIdentifier = String(binding.frame.input)
        root.field.accessibilityLabel = binding.name
        root.addArrangedSubview(root.field)
        return root
    }

    func start(_ current: @escaping @MainActor () -> Bool,
               visible: @escaping @MainActor (_ first: Bool) -> Bool) throws {
        installed = current
        self.visible = visible
        try apply(nil)
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        if window != nil && newWindow !== window { stop() }
        super.willMove(toWindow: newWindow)
    }

    override func willRemoveSubview(_ subview: UIView) {
        if subview === field { stop() }
        super.willRemoveSubview(subview)
    }

    private func removeAction() {
        if let action {
            field.removeTarget(action, action: Self.selector, for: .valueChanged)
            self.action = nil
        }
    }

    func stop() {
        guard let binding else { return }
        self.binding = nil
        installed = nil
        visible = nil
        report = nil
        binding.stop()
        clear()
    }

    private func clear() {
        removeAction()
        isHidden = true
        field.isEnabled = false
        field.setOn(false, animated: false)
        field.accessibilityIdentifier = nil
        field.accessibilityLabel = nil
    }

    func publish(_ checked: Bool) throws { try apply(checked) }

    fileprivate func changed(_ sender: UISwitch, from source: SwitchAction) {
        guard sender === field, !stopped, !applying else { return }
        do {
            try apply(field.isOn, from: source)
        } catch {
            let notify = report
            stop()
            notify?(error)
        }
    }

    private func checkMount() throws {
        guard let window, installed?() == true, let binding, self.window === window,
              field.window === window, field.superview === self, arrangedSubviews.first === field,
              field.accessibilityIdentifier == String(binding.frame.input),
              field.accessibilityLabel?.utf8.elementsEqual(binding.name.utf8) == true, !stopped
        else { throw TextFailure.unavailable }
    }

    private func registered(_ target: SwitchAction) -> Bool {
        let actions = field.actions(forTarget: target, forControlEvent: .valueChanged)
        return actions?.contains(NSStringFromSelector(Self.selector)) == true
    }

    private func exposed(first: Bool) -> Bool {
        guard visible?(first) == true else { return false }
        let interactive = binding?.frame.disabled == 0
        var view: UIView? = field
        while let parent = view {
            if parent.isHidden || parent.alpha <= 0 || (interactive && !parent.isUserInteractionEnabled) {
                return false
            }
            view = parent.superview
        }
        return true
    }

    private func apply(_ value: Bool?, from source: SwitchAction? = nil) throws {
        guard !applying, let binding else { throw TextFailure.unavailable }
        applying = true
        defer {
            if stopped { clear() }
            applying = false
        }
        do {
            try checkMount()
            var frame = binding.frame
            if let value {
                if let source {
                    guard source === action, frame.disabled == 0, exposed(first: false) else {
                        field.setOn(frame.checked == 1, animated: false)
                        if frame.disabled != 0 { field.isEnabled = false }
                        return
                    }
                    guard field.isEnabled, field.isOn == value, registered(source)
                    else { throw TextFailure.unavailable }
                    guard value != (frame.checked == 1) else { return }
                } else if !exposed(first: false) {
                    throw TextFailure.unavailable
                }
                frame = try binding.propose(value, user: source != nil)
            }
            guard frame.checked <= 1, frame.disabled <= 1 else { throw TextFailure.invalid }
            removeAction()
            field.setOn(frame.checked == 1, animated: false)
            field.isEnabled = frame.disabled == 0
            let next = SwitchAction(self)
            action = next
            field.addTarget(next, action: Self.selector, for: .valueChanged)
            try checkMount()
            guard exposed(first: value == nil), registered(next), field.isOn == (frame.checked == 1),
                  field.isEnabled == (frame.disabled == 0), !field.frame.isEmpty, bounds.contains(field.frame)
            else { throw TextFailure.unavailable }
            try binding.confirm(frame)
        } catch {
            if source == nil { stop() }
            throw error
        }
    }
}
#endif
