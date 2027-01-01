#if os(iOS)
import UIKit
import NowUITexts
import CNowUI

/// 不可变单页。段序号只在这次挂载内有效，标题和行键都不能跨段定位。
final class IndexListRoot: UITableView, UITableViewDataSource {
    private var page: [UInt8] = []
    private var sections: [NowuiIndexSection] = []
    private var titles: [String] = []
    private var rows: [NowuiListRow] = []
    // UIKit 可能仍持有已移到屏外的单元格。停用时一并清空，不延长其寿命。
    private let cells = NSHashTable<UITableViewCell>.weakObjects()
    private var authorized: (@MainActor () -> Bool)?

    // 合法索引至少有一段。离窗后原挂载永不复活。
    var stopped: Bool { sections.isEmpty }

    static func read(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation) throws -> IndexListRoot {
        guard let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.invalid }
        var record = approved.record
        let size = record.size
        let limit = NOWUI_MAX_LABELS
        var sections = [NowuiIndexSection](repeating: NowuiIndexSection(), count: Int(limit))
        var rows = [NowuiListRow](repeating: NowuiListRow(), count: Int(limit))
        var sectionCount: UInt32 = 0, rowCount: UInt32 = 0
        let status = nowui_index_list(&record, size, manifest, m, page, p,
            &sections, UInt32(MemoryLayout<NowuiIndexSection>.stride), limit, &sectionCount,
            &rows, UInt32(MemoryLayout<NowuiListRow>.stride), limit, &rowCount)
        guard status == NOWUI_OK else { throw TextFailure.native(status) }
        guard sectionCount > 0, sectionCount <= limit, rowCount <= limit else { throw TextFailure.invalid }

        let table = IndexListRoot(frame: .zero, style: .plain)
        table.page = page
        table.rows = Array(rows.prefix(Int(rowCount)))
        table.sections = Array(sections.prefix(Int(sectionCount)))
        table.titles = table.sections.map { section in
            let start = Int(section.label_offset)
            return String(decoding: page[start..<(start + Int(section.label_length))], as: UTF8.self)
        }
        return table
    }

    func start(_ current: @escaping @MainActor () -> Bool) {
        authorized = current
        allowsSelection = false
        sectionIndexMinimumDisplayRowCount = 0
        register(UITableViewCell.self, forCellReuseIdentifier: "text")
        dataSource = self
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            authorized = nil
            sections = []
            dataSource = nil
            titles = []
            rows = []
            page = []
            for cell in cells.allObjects { clear(cell) }
        }
    }

    private func clear(_ cell: UITableViewCell) {
        cell.accessibilityIdentifier = nil
        cell.contentConfiguration = nil
    }

    private func active(_ table: UITableView) -> Bool {
        table === self && authorized?() == true && authorized != nil && window != nil && !isHidden
    }

    func numberOfSections(in tableView: UITableView) -> Int { sections.count }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections.indices.contains(section) ? Int(sections[section].row_count) : 0
    }

    func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        active(tableView) && titles.indices.contains(section) ? titles[section] : nil
    }

    func sectionIndexTitles(for tableView: UITableView) -> [String]? {
        active(tableView) ? titles : nil
    }

    func tableView(_ tableView: UITableView, sectionForSectionIndexTitle title: String, at index: Int) -> Int {
        guard active(tableView), titles.indices.contains(index) else { return NSNotFound }
        return index
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "text", for: indexPath)
        guard active(tableView), sections.indices.contains(indexPath.section) else {
            clear(cell)
            return cell
        }
        let section = sections[indexPath.section]
        guard (0..<Int(section.row_count)).contains(indexPath.row) else {
            clear(cell)
            return cell
        }
        let row = rows[Int(section.first_row) + indexPath.row]
        let start = Int(row.text_offset)
        var content = cell.defaultContentConfiguration()
        content.text = String(decoding: page[start..<(start + Int(row.text_length))], as: UTF8.self)
        content.textProperties.numberOfLines = 0
        cells.add(cell)
        cell.accessibilityIdentifier = String(row.reference)
        cell.contentConfiguration = content
        if !active(tableView) { clear(cell) }
        return cell
    }
}
#endif
