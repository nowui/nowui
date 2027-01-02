#if os(iOS)
import UIKit
import NowUITexts

private final class ChoiceField: UIButton {
    var lifetime: ControlLifetime?
}

final class ChoiceRoot: UIStackView, ChoiceSurface {
    private static let selector = #selector(ChoiceAction.changed(_:))
    private let binding: ChoiceBinding
    private var fields: [ChoiceField] = []
    private var installed: (@MainActor () -> Bool)?
    private var visible: (@MainActor (Bool) -> Bool)?
    private var report: (@MainActor (Error) -> Void)?
    var applying: Bool { binding.applying }
    var stopped: Bool { binding.stopped }

    init(_ binding: ChoiceBinding, _ owner: ControlLifetime, _ report: @escaping @MainActor (Error) -> Void) {
        self.binding = binding
        self.report = report
        super.init(frame: .zero)
        accessibilityLabel = binding.name
        accessibilityContainerType = .semanticGroup
        shouldGroupAccessibilityChildren = true
        let off = UIImage(systemName: binding.multiple ? "square" : "circle")
        let on = UIImage(systemName: binding.multiple ? "checkmark.square" : "largecircle.fill.circle")
        for option in binding.options {
            let field = ChoiceField(type: .system)
            field.lifetime = owner
            field.setTitle(option.label, for: .normal)
            field.setImage(off, for: .normal)
            field.setImage(on, for: .selected)
            field.titleLabel?.numberOfLines = 0
            field.contentHorizontalAlignment = .leading
            field.changesSelectionAsPrimaryAction = true
            field.accessibilityIdentifier = String(option.reference)
            field.accessibilityLabel = option.label
            field.isEnabled = false
            field.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            fields.append(field)
            addArrangedSubview(field)
        }
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError("ChoiceRoot requires a verified binding") }

    func start(_ current: @escaping @MainActor () -> Bool,
               visible: @escaping @MainActor (Bool) -> Bool) throws {
        installed = current
        self.visible = visible
        guard let report else { throw TextFailure.unavailable }
        self.report = nil
        try binding.start(self, report: report)
    }

    func publish(_ value: ChoiceValue) throws { try binding.publish(value) }
    func stop() { binding.stop() }

    override func willMove(toWindow newWindow: UIWindow?) {
        if window != nil && newWindow !== window { stop() }
        super.willMove(toWindow: newWindow)
    }

    override func willRemoveSubview(_ subview: UIView) {
        if subview is ChoiceField { stop() }
        super.willRemoveSubview(subview)
    }

    func control(at index: Int) -> AnyObject { fields[index] }

    func checkMount(first: Bool) throws -> Bool {
        guard installed?() == true, window != nil, !stopped,
              accessibilityLabel?.utf8.elementsEqual(binding.name.utf8) == true
        else { throw TextFailure.unavailable }
        var view: UIView? = self
        while let parent = view {
            if parent.isHidden || parent.alpha <= 0 || (binding.enabled && !parent.isUserInteractionEnabled) {
                return false
            }
            view = parent.superview
        }
        return visible?(first) == true
    }

    func render(_ checked: [Bool], _ actions: [ChoiceAction]) {
        for (field, (on, target)) in zip(fields, zip(checked, actions)) {
            field.removeTarget(nil, action: Self.selector, for: .primaryActionTriggered)
            if field.isSelected != on { field.isSelected = on }
            field.isEnabled = binding.enabled
            field.addTarget(target, action: Self.selector, for: .primaryActionTriggered)
        }
        layoutIfNeeded()
    }

    func read(_ actions: [ChoiceAction]) throws -> [UInt8] {
        let options = binding.options
        let ordered = arrangedSubviews
        guard ordered.count == fields.count, fields.count == actions.count, fields.count == options.count
        else { throw TextFailure.unavailable }
        return try fields.indices.map { i in
            let field = fields[i]
            let option = options[i]
            let names = field.actions(forTarget: actions[i], forControlEvent: .primaryActionTriggered)
            guard ordered[i] === field, field.superview === self, field.window === window,
                  !field.isHidden, field.alpha > 0, field.isUserInteractionEnabled, !field.frame.isEmpty,
                  field.accessibilityIdentifier == String(option.reference),
                  field.currentTitle?.utf8.elementsEqual(option.label.utf8) == true,
                  field.accessibilityLabel?.utf8.elementsEqual(option.label.utf8) == true,
                  field.changesSelectionAsPrimaryAction, field.isEnabled == binding.enabled,
                  names == [NSStringFromSelector(Self.selector)] else { throw TextFailure.unavailable }
            return field.isSelected ? 1 : 0
        }
    }

    func clear() {
        installed = nil
        visible = nil
        report = nil
        isHidden = true
        accessibilityLabel = nil
        for field in fields {
            field.removeTarget(nil, action: Self.selector, for: .primaryActionTriggered)
            field.isEnabled = false
            field.isSelected = false
            field.setTitle(nil, for: .normal)
            field.accessibilityLabel = nil
            field.accessibilityIdentifier = nil
        }
    }
}
#endif
