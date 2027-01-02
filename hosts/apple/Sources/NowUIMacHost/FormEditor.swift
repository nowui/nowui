#if os(macOS)
import AppKit

/// 只替换本字段的编辑器，沿用系统输入、选区和撤销。其他控件仍取窗口默认编辑器。
private final class FormCell: NSTextFieldCell {
    let editor = FormEditor(frame: .zero)
    override func fieldEditor(for controlView: NSView) -> NSTextView? { editor }
}

final class FormEditor: NSTextView {
    // 只撤销本字段的原文。窗口的共享历史还可能属于其他控件。
    private let history = UndoManager()
    override var undoManager: UndoManager? { history }

    private weak var root: InputRoot?
    private(set) var draft = ""
    private var depth = 0
    private var pending = false
    var updating: Bool { depth != 0 }

    static func bind(_ root: InputRoot, draft: String) -> FormEditor {
        let cell = FormCell(textCell: draft)
        let editor = cell.editor
        editor.root = root
        editor.draft = draft
        editor.isFieldEditor = true
        editor.isRichText = false
        editor.allowsUndo = true
        cell.isEditable = true
        cell.isSelectable = true
        cell.usesSingleLineMode = true
        root.field.cell = cell
        return editor
    }

    // unmarkText 可以嵌套 insertText。只采纳最外层结束时那份无标记的实际文字。
    private func edit(_ action: () -> Void) {
        depth += 1
        action()
        depth -= 1
        if !updating && pending { changed() }
    }

    override func setMarkedText(_ value: Any, selectedRange: NSRange, replacementRange: NSRange) {
        edit { super.setMarkedText(value, selectedRange: selectedRange, replacementRange: replacementRange) }
    }

    override func insertText(_ value: Any, replacementRange: NSRange) {
        edit { super.insertText(value, replacementRange: replacementRange) }
    }

    override func unmarkText() {
        edit { super.unmarkText() }
    }

    func changed() {
        guard let root, root.active, root.editor === self, window?.contentView === root else { return }
        pending = updating
        guard !updating, !hasMarkedText() else { return }
        let value = string
        if !value.utf8.elementsEqual(draft.utf8) { root.editedDraft() }
        // 核权时可能转焦。结束编辑后以原字段实际保存的文字为准，不能读下一框的编辑器。
        guard root.current(), self.root === root, !hasMarkedText(),
              root.field.stringValue.utf8.elementsEqual(value.utf8) else { return }
        draft = value
    }

    func stop() {
        root = nil
        pending = false
        draft = ""
        breakUndoCoalescing()
        history.removeAllActions()
        history.disableUndoRegistration()
        allowsUndo = false
        string = ""
    }
}
#endif
