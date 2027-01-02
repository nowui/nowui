#if os(macOS)
import AppKit
import NowUITexts

private final class ChoiceField: NSButton {
    var lifetime: ControlLifetime?
}

private final class ChoiceStack: NSStackView {
    override var isFlipped: Bool { true }
}

final class ChoiceRoot: NSScrollView, ChoiceSurface {
    private static let selector = #selector(ChoiceAction.changed(_:))
    private let stack = ChoiceStack()
    private var fields: [ChoiceField] = []
    let binding: ChoiceBinding
    private var current: (@MainActor (Bool) -> Bool)?
    private var report: (@MainActor (Error) -> Void)?

    init(_ binding: ChoiceBinding, _ owner: ControlLifetime, report: @escaping @MainActor (Error) -> Void,
         current: @escaping @MainActor (Bool) -> Bool) {
        self.binding = binding
        self.current = current
        self.report = report
        super.init(frame: .zero)
        hasVerticalScroller = true
        hasHorizontalScroller = true
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.detachesHiddenViews = false
        stack.setAccessibilityElement(true)
        stack.setAccessibilityRole(binding.multiple ? .group : .radioGroup)
        stack.setAccessibilityLabel(binding.name)
        for option in binding.options {
            let field = ChoiceField()
            field.lifetime = owner
            field.setButtonType(binding.multiple ? .switch : .radio)
            field.title = option.label
            field.identifier = .init(String(option.reference))
            field.setAccessibilityLabel(option.label)
            field.isEnabled = false
            fields.append(field)
            stack.addArrangedSubview(field)
        }
        stack.setFrameSize(stack.fittingSize)
        documentView = stack
    }

    required init?(coder: NSCoder) { nil }

    func start() throws {
        guard let report else { throw TextFailure.unavailable }
        self.report = nil
        try binding.start(self, report: report)
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window != nil && newWindow !== window { binding.stop() }
        super.viewWillMove(toWindow: newWindow)
    }

    func control(at index: Int) -> AnyObject { fields[index] }

    func checkMount(first: Bool) throws -> Bool {
        guard let window, window.contentView === self, current?(first) == true,
              self.window === window, window.contentView === self, !binding.stopped,
              documentView === stack, stack.window === window, !stack.isHiddenOrHasHiddenAncestor,
              stack.accessibilityLabel()?.utf8.elementsEqual(binding.name.utf8) == true
        else { throw TextFailure.unavailable }
        return true
    }

    func render(_ checked: [Bool], _ actions: [ChoiceAction]) {
        for (field, (on, target)) in zip(fields, zip(checked, actions)) {
            field.action = nil
            field.target = nil
            let state: NSControl.StateValue = on ? .on : .off
            if field.state != state { field.state = state }
            field.isEnabled = binding.enabled
            field.target = target
            field.action = Self.selector
        }
        layoutSubtreeIfNeeded()
    }

    func read(_ actions: [ChoiceAction]) throws -> [UInt8] {
        let options = binding.options
        let ordered = stack.arrangedSubviews
        guard ordered.count == fields.count, fields.count == actions.count, fields.count == options.count
        else { throw TextFailure.unavailable }
        return try fields.indices.map { i in
            let field = fields[i]
            let option = options[i]
            guard ordered[i] === field, field.window === window, !field.isHiddenOrHasHiddenAncestor,
                  !field.frame.isEmpty, field.identifier?.rawValue == String(option.reference),
                  field.title.utf8.elementsEqual(option.label.utf8),
                  field.accessibilityLabel()?.utf8.elementsEqual(option.label.utf8) == true,
                  field.target === actions[i], field.action == Self.selector, field.isEnabled == binding.enabled,
                  field.state == .on || field.state == .off else { throw TextFailure.unavailable }
            return field.state == .on ? 1 : 0
        }
    }

    func clear() {
        current = nil
        report = nil
        isHidden = true
        stack.setAccessibilityLabel(nil)
        for field in fields {
            field.action = nil
            field.target = nil
            field.isEnabled = false
            field.state = .off
            field.title = ""
            field.setAccessibilityLabel(nil)
            field.identifier = nil
        }
    }
}
#endif
