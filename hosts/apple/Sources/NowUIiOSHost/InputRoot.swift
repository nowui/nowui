#if os(iOS)
import UIKit
import NowUITexts

/// 每次展示独占一个单行编辑器。UIKit 持有组字、选区和撤销。
final class InputRoot: UIStackView {
    let field = UITextField()
    let echo = UILabel()
    private var authorized: (@MainActor () -> Bool)?
    private var visible: (@MainActor () -> Bool)?
    private var pending: String?
    private var checking = false

    static func make(_ binding: SceneInput) -> InputRoot {
        let root = InputRoot()
        root.field.text = ""
        root.field.accessibilityIdentifier = String(binding.input)
        root.field.accessibilityLabel = binding.name
        root.field.borderStyle = .roundedRect
        root.echo.accessibilityIdentifier = String(binding.echo)
        root.echo.text = ""
        root.echo.numberOfLines = 0
        root.addArrangedSubview(root.field)
        root.addArrangedSubview(root.echo)
        return root
    }

    var canReplace: Bool {
        !checking && !field.isFirstResponder && field.markedTextRange == nil && field.text?.isEmpty != false
    }

    func start(_ current: @escaping @MainActor () -> Bool, visible: @escaping @MainActor () -> Bool) {
        authorized = current
        self.visible = visible
        guard let window, let scene = window.windowScene else { stop(); return }
        NotificationCenter.default.addObserver(self, selector: #selector(resume(_:)),
            name: UIScene.didActivateNotification, object: scene)
        NotificationCenter.default.addObserver(self, selector: #selector(resume(_:)),
            name: UIWindow.didBecomeVisibleNotification, object: window)
        field.addTarget(self, action: #selector(changed), for: .editingChanged)
    }

    @objc private func resume(_ notification: Notification) { refresh() }

    // 恢复只复核最后一次确认事件。回前台本身不能确认组字或无事件的回填。
    func refresh() {
        guard let pending, !checking else { return }
        reflect(pending)
    }

    private func current() -> Bool {
        guard let window, authorized?() == true, authorized != nil, self.window === window,
              field.superview === self, echo.superview === self, !isHidden, superview?.isHidden == false else {
            stop()
            return false
        }
        return true
    }

    @objc private func changed(_ sender: UITextField) {
        guard sender === field, authorized != nil else { return }
        guard !checking else { stop(); return }
        reflect(field.markedTextRange == nil ? field.text : nil)
    }

    private func reflect(_ value: String?) {
        checking = true
        defer { checking = false }
        guard current() else { return }
        guard visible?() == true else { pending = value; return }
        pending = nil
        guard let value, field.markedTextRange == nil,
              field.text?.utf8.elementsEqual(value.utf8) == true,
              echo.text?.utf8.elementsEqual(value.utf8) != true else { return }
        echo.text = value
        _ = current()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil { stop() }
    }

    func stop() {
        guard authorized != nil else { return }
        authorized = nil
        visible = nil
        pending = nil
        NotificationCenter.default.removeObserver(self, name: UIScene.didActivateNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIWindow.didBecomeVisibleNotification, object: nil)
        field.removeTarget(self, action: #selector(changed), for: .editingChanged)
        isHidden = true
        field.isEnabled = false
        field.text = nil
        echo.text = nil
    }
}
#endif
