#if os(macOS)
import AppKit
import CNowUI

/// 一个滚动区。固定表格和无表头的单列列表共用原生行复用及挂载寿命。
final class ListRoot: NSScrollView, NSTableViewDataSource, NSTableViewDelegate {
    private let table = NSTableView()
    private var page: [UInt8] = []
    private var rows: [NowuiTableRow] = []
    private var labels: [NowuiLabel] = []
    private var lifetime: ControlLifetime?
    // 停用时也清空仍被外部持有的离屏控件，不阻碍 AppKit 回收。
    private let cells = NSHashTable<ListCell>.weakObjects()
    private(set) var index: NowuiTableIndex?
    var active: Bool { !rows.isEmpty }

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
        for row in rows.prefix(Int(count)) {
            root.rows.append(.init(reference: row.reference, key_offset: row.key_offset, key_length: row.key_length))
            root.labels.append(.init(reference: row.reference, offset: row.text_offset, length: row.text_length))
        }
        root.configure(page, lifetime)
        return root
    }

    static func readTable(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                          _ lifetime: ControlLifetime) throws -> ListRoot {
        let root = ListRoot()
        (root.index, root.rows, root.labels) = try lifetime.channel.tableIndex(manifest, page, approved)
        root.configure(page, lifetime)
        return root
    }

    private func string(_ label: NowuiLabel) -> String {
        let start = Int(label.offset)
        return String(decoding: page[start..<(start + Int(label.length))], as: UTF8.self)
    }

    private func configure(_ page: [UInt8], _ lifetime: ControlLifetime) {
        self.page = page
        self.lifetime = lifetime
        hasVerticalScroller = true
        table.style = .plain
        table.selectionHighlightStyle = .none
        table.allowsColumnReordering = false
        table.allowsColumnResizing = false
        if let index {
            hasHorizontalScroller = true
            for header in labels.prefix(Int(index.column_count)) {
                let column = NSTableColumn(identifier: .init(String(header.reference)))
                column.title = string(header)
                column.isEditable = false
                column.minWidth = max(column.width, ceil(column.headerCell.cellSize.width))
                column.resizingMask = .autoresizingMask
                table.addTableColumn(column)
            }
        } else {
            table.headerView = nil
            let column = NSTableColumn(identifier: .init("text"))
            column.isEditable = false
            column.resizingMask = .autoresizingMask
            table.addTableColumn(column)
        }
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.usesAutomaticRowHeights = true
        table.delegate = self
        table.dataSource = self
        documentView = table
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }
    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }

    func tableView(_ tableView: NSTableView, viewFor column: NSTableColumn?, row: Int) -> NSView? {
        guard tableView === table, let column, let lifetime, rows.indices.contains(row),
              let c = table.tableColumns.firstIndex(where: { $0 === column }) else { return nil }
        let id = column.identifier
        let cell = table.makeView(withIdentifier: id, owner: nil) as? ListCell ?? ListCell()
        cells.add(cell)
        cell.identifier = id
        guard rows.indices.contains(row) else { return nil }
        // makeView 可能同步触发离窗。只按本次挂载的原列和原行取值。
        let item = rows[row]
        let start = Int(item.key_offset)
        let key = page[start..<(start + Int(item.key_length))]
        let header: NowuiLabel?
        let value: NowuiLabel
        if let index {
            let width = Int(index.column_count)
            guard c < width, id.rawValue == String(labels[c].reference) else { return nil }
            header = labels[c]
            value = labels[(1 + row) * width + c]
        } else {
            header = nil
            value = labels[row]
        }
        cell.bind(lifetime, .init(key: key, row: item.reference, column: header?.reference, text: value.reference),
                  header.map(string), string(value))
        guard active else {
            cell.clear()
            return nil
        }
        return cell
    }

    func tableView(_ tableView: NSTableView, didRemove view: NSTableRowView, forRow row: Int) {
        for c in 0..<view.numberOfColumns {
            (view.view(atColumn: c) as? ListCell)?.clear()
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stop() }
    }

    func stop() {
        guard active else { return }
        rows = []
        labels = []
        page = []
        index = nil
        isHidden = true
        for cell in cells.allObjects { cell.clear() }
        for column in table.tableColumns { column.title = "" }
        table.reloadData()
        table.delegate = nil
        table.dataSource = nil
        documentView = nil
    }
}

final class ListCell: NSTableCellView {
    struct Binding {
        let key: ArraySlice<UInt8>
        let row: UInt32
        let column: UInt32?
        let text: UInt32
    }
    private(set) var binding: Binding?
    private var lifetime: ControlLifetime?

    func bind(_ lifetime: ControlLifetime, _ binding: Binding, _ title: String?, _ value: String) {
        self.lifetime = lifetime
        self.binding = binding
        if textField == nil {
            let label = NSTextField(wrappingLabelWithString: "")
            // 自动行高必须容纳换行后的全部正文，包括横向滚动才露出的列。
            label.setContentCompressionResistancePriority(.required, for: .vertical)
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
        textField?.setAccessibilityLabel(title)
        textField?.stringValue = value
    }

    func clear() {
        binding = nil
        textField?.setAccessibilityLabel(nil)
        textField?.stringValue = ""
    }
}
#endif
