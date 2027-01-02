#if os(macOS)
import AppKit
import CNowUI

extension NowuiLabel {
    func string(in page: [UInt8]) throws -> String {
        let start = Int(offset), end = start + Int(length)
        guard end <= page.count, let text = String(bytes: page[start..<end], encoding: .utf8)
        else { throw TextFailure.invalid }
        return text
    }
}

/// 普通输入即时回显。表单由原控件编辑草稿，保留原正文。
final class InputRoot: NSStackView, NSTextFieldDelegate {
    var onStop: (@MainActor () -> Void)?
    let field = NSTextField(string: "")
    let echo = NSTextField(labelWithString: "")
    private(set) var form: FormEditor?
    private var lifetime: ControlLifetime?
    private var authorized: (@MainActor () -> Bool)?
    private var edited: (@MainActor () -> Void)?

    static func read(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                     _ lifetime: ControlLifetime, authorized: @escaping @MainActor () -> Bool,
                     edited: @escaping @MainActor () -> Void) throws -> InputRoot {
        let index = try lifetime.channel.inputIndex(manifest, page, approved)
        guard index.initial.length == 0 else { throw TextFailure.invalid }
        return try make(index.input, index.echo, index.label.string(in: page), lifetime, authorized, edited)
    }

    static func formEditor(_ index: NowuiTextFormIndex, _ page: [UInt8], _ lifetime: ControlLifetime,
                           authorized: @escaping @MainActor () -> Bool,
                           edited: @escaping @MainActor () -> Void) throws -> InputRoot {
        let name = try index.label.string(in: page)
        let root = make(index.input, index.echo, name, lifetime, authorized, edited)
        root.echo.stringValue = try index.initial.string(in: page)
        let draft = try index.draft.string(in: page)
        root.form = FormEditor.bind(root, draft: draft)
        return root
    }

    private static func make(_ input: UInt32, _ output: UInt32, _ name: String, _ lifetime: ControlLifetime,
                             _ authorized: @escaping @MainActor () -> Bool,
                             _ edited: @escaping @MainActor () -> Void) -> InputRoot {
        let root = InputRoot()
        root.lifetime = lifetime
        root.authorized = authorized
        root.edited = edited
        root.orientation = .vertical
        root.alignment = .leading
        root.field.identifier = .init(String(input))
        root.field.usesSingleLineMode = true
        root.field.setAccessibilityLabel(name)
        root.field.delegate = root
        root.echo.identifier = .init(String(output))
        root.echo.lineBreakMode = .byTruncatingTail
        root.addArrangedSubview(root.field)
        root.addArrangedSubview(root.echo)
        root.field.widthAnchor.constraint(equalTo: root.widthAnchor).isActive = true
        root.echo.widthAnchor.constraint(equalTo: root.widthAnchor).isActive = true
        return root
    }

    // AppKit 可在同窗多个输入框间共用 field editor，每次都向原控件取。
    var editor: NSTextView? { field.currentEditor() as? NSTextView }
    var active: Bool { authorized != nil }

    func current() -> Bool {
        guard let window, window.contentView === self, authorized?() == true,
              authorized != nil, self.window === window, window.contentView === self,
              field.window === window, echo.window === window else {
            stop()
            return false
        }
        return true
    }

    // 部分撤销只更新编辑存储。按原字段当次编辑期核对原撤销管理器。
    func controlTextDidBeginEditing(_ note: Notification) {
        guard note.object as? NSTextField === field, let form, editor === form,
              let manager = form.undoManager else { return }
        stopObserving()
        for name in [Notification.Name.NSUndoManagerDidUndoChange, .NSUndoManagerDidRedoChange] {
            NotificationCenter.default.addObserver(self, selector: #selector(historyChanged), name: name, object: manager)
        }
    }

    func controlTextDidEndEditing(_ note: Notification) {
        if note.object as? NSTextField === field { stopObserving() }
    }

    private func stopObserving() {
        guard form != nil else { return }
        NotificationCenter.default.removeObserver(self, name: .NSUndoManagerDidUndoChange, object: nil)
        NotificationCenter.default.removeObserver(self, name: .NSUndoManagerDidRedoChange, object: nil)
    }

    @objc private func historyChanged(_ note: Notification) {
        if let form, note.object as? UndoManager === form.undoManager { form.changed() }
    }

    func controlTextDidChange(_ notification: Notification) {
        guard notification.object as? NSTextField === field, window?.contentView === self,
              authorized != nil else { return }
        if let form {
            form.changed()
            return
        }
        guard editor?.hasMarkedText() != true else { return }
        let value = field.stringValue
        // Swift 的字符串相等会把不同编码的组合字符视为相同，回显须保留原文。
        guard !echo.stringValue.utf8.elementsEqual(value.utf8) else { return }
        // 核对安装时宿主可能同步请求关闭。先保护本次编辑，再核是否可交付正文。
        edited?()
        guard current(), editor?.hasMarkedText() != true,
              field.stringValue.utf8.elementsEqual(value.utf8) else { return }
        echo.stringValue = value
    }

    func editedDraft() { edited?() }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stop() }
    }

    func stop() {
        guard authorized != nil else { return }
        authorized = nil
        edited = nil
        let stopped = onStop
        onStop = nil
        stopped?()
        stopObserving()
        field.delegate = nil
        // 隐藏或结束编辑都可能同步通知文字存储。先撤销原框的历史。
        form?.stop()
        isHidden = true
        field.abortEditing()
        form = nil
        field.isEnabled = false
        field.stringValue = ""
        echo.stringValue = ""
    }
}
#endif
