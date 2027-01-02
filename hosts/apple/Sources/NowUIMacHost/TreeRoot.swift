#if os(macOS)
import AppKit
import CNowUI

/// 每次挂载各建一棵原生树。节点只存原页位置，展开和滚动由 AppKit 维护。
final class TreeRoot: NSScrollView, NSOutlineViewDataSource, NSOutlineViewDelegate {
    private final class Node: NSObject {
        weak var root: TreeRoot?
        let row: NowuiListRow
        var children: [Node] = []

        init(_ root: TreeRoot, _ row: NowuiListRow) {
            self.root = root
            self.row = row
        }
    }

    private let outline = NSOutlineView()
    private var roots: [Node] = []
    private var page: [UInt8] = []
    private var lifetime: ControlLifetime?
    private let cells = NSHashTable<ListCell>.weakObjects()
    var active: Bool { !roots.isEmpty }

    static func read(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                     _ lifetime: ControlLifetime) throws -> TreeRoot {
        let (label, nodes) = try lifetime.channel.treeIndex(manifest, page, approved)
        let root = TreeRoot()
        root.page = page
        root.lifetime = lifetime
        var path: [Node] = []
        for item in nodes {
            let level = Int(item.level)
            guard level > 0, level <= path.count + 1 else { throw TextFailure.invalid }
            path.removeLast(path.count + 1 - level)
            let node = Node(root, item.row)
            if let parent = path.last { parent.children.append(node) }
            else { root.roots.append(node) }
            path.append(node)
        }
        let start = Int(label.offset)
        let name = String(decoding: page[start..<(start + Int(label.length))], as: UTF8.self)
        root.configure(name, label.reference)
        return root
    }

    private func configure(_ name: String, _ reference: UInt32) {
        hasVerticalScroller = true
        hasHorizontalScroller = true
        outline.style = .plain
        outline.headerView = nil
        outline.allowsColumnReordering = false
        outline.allowsColumnResizing = false
        outline.setAccessibilityLabel(name)
        let column = NSTableColumn(identifier: .init(String(reference)))
        column.isEditable = false
        column.resizingMask = .autoresizingMask
        outline.addTableColumn(column)
        outline.outlineTableColumn = column
        outline.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        outline.usesAutomaticRowHeights = true
        outline.delegate = self
        outline.dataSource = self
        documentView = outline
    }

    private func children(_ item: Any?) -> [Node] {
        guard let item else { return roots }
        guard active, let node = item as? Node, node.root === self else { return [] }
        return node.children
    }

    func outlineView(_ view: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        view === outline ? children(item).count : 0
    }

    func outlineView(_ view: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        let items = children(item)
        guard view === outline, items.indices.contains(index) else { return NSNull() }
        return items[index]
    }

    func outlineView(_ view: NSOutlineView, isItemExpandable item: Any) -> Bool {
        view === outline && !children(item).isEmpty
    }

    func outlineView(_ view: NSOutlineView, viewFor column: NSTableColumn?, item: Any) -> NSView? {
        guard view === outline, let column, column === outline.outlineTableColumn,
              let node = item as? Node, node.root === self, active, let lifetime else { return nil }
        let id = column.identifier
        let cell = outline.makeView(withIdentifier: id, owner: nil) as? ListCell ?? ListCell()
        cells.add(cell)
        cell.identifier = id
        guard active else { return nil }
        let row = node.row
        let key = Int(row.key_offset), text = Int(row.text_offset)
        let bytes = page[key..<(key + Int(row.key_length))]
        let value = String(decoding: page[text..<(text + Int(row.text_length))], as: UTF8.self)
        cell.bind(lifetime, .init(key: bytes, row: row.reference, column: nil, text: row.reference), nil, value)
        guard active else {
            cell.clear()
            return nil
        }
        return cell
    }

    // 首次装配时展开按钮可能晚于行加入。复用整行时，按钮也可能早已在场。
    private final class Row: NSTableRowView {
        private weak var disclosure: NSCell?

        override func didAddSubview(_ view: NSView) {
            super.didAddSubview(view)
            if view is ListCell || view.identifier == NSOutlineView.disclosureButtonIdentifier { bindTitle() }
        }

        func bindTitle() {
            guard let button = subviews.first(where: { $0.identifier == NSOutlineView.disclosureButtonIdentifier }),
                  let cell = subviews.first(where: { $0 is ListCell }) as? ListCell,
                  cell.binding != nil, let label = cell.textField,
                  let control = NSAccessibility.unignoredDescendant(of: button) as? NSCell
            else { clear(); return }
            // 关联本行实际公开的操作和文字，保留系统的展开动作、角色与开合值。
            disclosure = control
            control.setAccessibilityTitleUIElement(NSAccessibility.unignoredDescendant(of: label))
        }

        override func willRemoveSubview(_ view: NSView) {
            if view is ListCell || view.identifier == NSOutlineView.disclosureButtonIdentifier { clear() }
            super.willRemoveSubview(view)
        }

        func clear() {
            let control = disclosure
            disclosure = nil
            control?.setAccessibilityTitleUIElement(nil)
        }
    }

    func outlineView(_ view: NSOutlineView, rowViewForItem item: Any) -> NSTableRowView? {
        guard view === outline, active, let node = item as? Node, node.root === self,
              !node.children.isEmpty else { return nil }
        let id = NSUserInterfaceItemIdentifier("treeRow")
        let row = view.makeView(withIdentifier: id, owner: nil) as? Row ?? Row()
        row.identifier = id
        return active ? row : nil
    }

    func outlineView(_ view: NSOutlineView, didAdd rowView: NSTableRowView, forRow row: Int) {
        guard view === outline, active else { return }
        (rowView as? Row)?.bindTitle()
    }

    func outlineView(_ view: NSOutlineView, didRemove rowView: NSTableRowView, forRow row: Int) {
        guard view === outline else { return }
        (rowView as? Row)?.clear()
        guard rowView.numberOfColumns > 0 else { return }
        (rowView.view(atColumn: 0) as? ListCell)?.clear()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stop() }
    }

    func stop() {
        guard active else { return }
        roots = []
        page = []
        isHidden = true
        for cell in cells.allObjects {
            (cell.superview as? Row)?.clear()
            cell.clear()
        }
        outline.setAccessibilityLabel(nil)
        outline.delegate = nil
        outline.dataSource = nil
        documentView = nil
    }
}
#endif
