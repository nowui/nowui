#if os(macOS)
import AppKit
import CNowUI

/// 原窗口的单行编辑器保管选区、撤销和组字。只更新下方的只读正文。
final class InputRoot: NSStackView, NSTextFieldDelegate {
    let field = NSTextField(string: "")
    let echo = NSTextField(labelWithString: "")
    private var lifetime: ControlLifetime?
    private var authorized: (@MainActor () -> Bool)?
    private var edited: (@MainActor () -> Void)?

    static func read(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                     _ lifetime: ControlLifetime, authorized: @escaping @MainActor () -> Bool,
                     edited: @escaping @MainActor () -> Void) throws -> InputRoot {
        let index = try lifetime.channel.inputIndex(manifest, page, approved)
        let start = Int(index.label.offset)
        let end = start + Int(index.label.length)
        guard index.initial.length == 0, end <= page.count,
              let name = String(bytes: page[start..<end], encoding: .utf8)
        else { throw TextFailure.invalid }
        let root = InputRoot()
        root.lifetime = lifetime
        root.authorized = authorized
        root.edited = edited
        root.orientation = .vertical
        root.alignment = .leading
        root.field.identifier = .init(String(index.input))
        root.field.usesSingleLineMode = true
        root.field.setAccessibilityLabel(name)
        root.field.delegate = root
        root.echo.identifier = .init(String(index.echo))
        root.echo.lineBreakMode = .byTruncatingTail
        root.addArrangedSubview(root.field)
        root.addArrangedSubview(root.echo)
        root.field.widthAnchor.constraint(equalTo: root.widthAnchor).isActive = true
        root.echo.widthAnchor.constraint(equalTo: root.widthAnchor).isActive = true
        return root
    }

    // AppKit 可在同窗多个输入框间共用 field editor，每次都向原控件取。
    var editor: NSTextView? { field.currentEditor() as? NSTextView }

    func current() -> Bool {
        guard let window, window.contentView === self, authorized?() == true,
              authorized != nil, self.window === window, window.contentView === self,
              field.window === window, echo.window === window else {
            stop()
            return false
        }
        return true
    }

    func controlTextDidChange(_ notification: Notification) {
        guard notification.object as? NSTextField === field, window?.contentView === self,
              authorized != nil, editor?.hasMarkedText() != true else { return }
        let value = field.stringValue
        // Swift 的字符串相等会把不同编码的组合字符视为相同，回显须保留原文。
        guard !echo.stringValue.utf8.elementsEqual(value.utf8) else { return }
        // 核对安装时宿主可能同步请求关闭。先保护本次编辑，再核是否可交付正文。
        edited?()
        guard current(), editor?.hasMarkedText() != true,
              field.stringValue.utf8.elementsEqual(value.utf8) else { return }
        echo.stringValue = value
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stop() }
    }

    func stop() {
        guard authorized != nil else { return }
        authorized = nil
        edited = nil
        field.delegate = nil
        isHidden = true
        field.abortEditing()
        field.isEnabled = false
        field.stringValue = ""
        echo.stringValue = ""
    }
}
#endif
