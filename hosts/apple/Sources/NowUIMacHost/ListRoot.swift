#if os(macOS)
import AppKit
import CNowUI

/// 一份索引只属于一次挂载的不可变页。滚动和实体复用交给 AppKit。
final class ListRoot: NSScrollView, NSTableViewDataSource, NSTableViewDelegate {
    private let table = NSTableView()
    private var page: [UInt8] = []
    private var rows: [NowuiListRow] = []
    private var lifetime: ControlLifetime?

    static func read(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                     _ lifetime: ControlLifetime) throws -> ListRoot {
        guard let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.invalid }
        var record = approved.record
        let size = record.size
        var rows = [NowuiListRow](repeating: NowuiListRow(), count: Int(NOWUI_MAX_LABELS))
        var count: UInt32 = 0
        let status = nowui_list_index(&record, size, manifest, m, page, p,
            &rows, UInt32(MemoryLayout<NowuiListRow>.stride), NOWUI_MAX_LABELS, &count)
        guard status == NOWUI_OK else { throw TextFailure.native(status) }
        guard count > 0, count <= NOWUI_MAX_LABELS else { throw TextFailure.invalid }
        let root = ListRoot()
        root.page = page
        root.rows = Array(rows.prefix(Int(count)))
        root.lifetime = lifetime
        root.configure()
        return root
    }

    private func configure() {
        hasVerticalScroller = true
        let column = NSTableColumn(identifier: .init("text"))
        column.resizingMask = .autoresizingMask
        table.headerView = nil
        table.style = .plain
        table.selectionHighlightStyle = .none
        table.addTableColumn(column)
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.usesAutomaticRowHeights = true
        table.delegate = self
        table.dataSource = self
        documentView = table
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }

    func tableView(_ tableView: NSTableView, viewFor column: NSTableColumn?, row: Int) -> NSView? {
        guard tableView === table, let id = column?.identifier, let lifetime,
              rows.indices.contains(row) else { return nil }
        let cell = table.makeView(withIdentifier: id, owner: nil) as? ListCell ?? ListCell()
        cell.identifier = id
        // AppKit 取回旧控件和写入标签时都可能同步触发停用。
        guard rows.indices.contains(row) else { return nil }
        let item = rows[row]
        let start = Int(item.text_offset)
        let value = page[start..<(start + Int(item.text_length))]
        cell.bind(lifetime, String(decoding: value, as: UTF8.self))
        guard !rows.isEmpty else {
            cell.clear()
            return nil
        }
        return cell
    }

    func tableView(_ tableView: NSTableView, didRemove view: NSTableRowView, forRow row: Int) {
        (view.view(atColumn: 0) as? ListCell)?.clear()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stop() }
    }

    func stop() {
        guard !rows.isEmpty else { return }
        rows = []
        page = []
        isHidden = true
        table.reloadData()
        table.delegate = nil
        table.dataSource = nil
        documentView = nil
    }
}

private final class ListCell: NSTableCellView {
    private var lifetime: ControlLifetime?

    func bind(_ lifetime: ControlLifetime, _ value: String) {
        self.lifetime = lifetime
        if textField == nil {
            let label = NSTextField(wrappingLabelWithString: "")
            label.isSelectable = false
            label.translatesAutoresizingMaskIntoConstraints = false
            label.lineBreakMode = .byCharWrapping
            addSubview(label)
            textField = label
            NSLayoutConstraint.activate([
                label.leadingAnchor.constraint(equalTo: leadingAnchor),
                label.trailingAnchor.constraint(equalTo: trailingAnchor),
                label.topAnchor.constraint(equalTo: topAnchor),
                label.bottomAnchor.constraint(equalTo: bottomAnchor)
            ])
        }
        textField?.stringValue = value
    }

    func clear() {
        textField?.stringValue = ""
    }
}
#endif
