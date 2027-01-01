#if os(iOS)
import Foundation
import CNowUI

/// 原页仅含空初值和固定读写绑定。当前文本与选区不经过此入口。
package struct SceneInput {
    package let input, echo: UInt32
    package let name: String

    @MainActor
    package init(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation) throws {
        guard let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.invalid }
        var record = approved.record
        let size = record.size
        var index = NowuiInputIndex()
        let status = nowui_scene_input_index(&record, size, manifest, m, page, p,
                                             &index, UInt32(MemoryLayout<NowuiInputIndex>.stride))
        guard status == NOWUI_OK else { throw TextFailure.native(status) }
        let start = Int(index.label.offset)
        let end = start + Int(index.label.length)
        guard index.initial.length == 0, end <= page.count,
              let name = String(bytes: page[start..<end], encoding: .utf8)
        else { throw TextFailure.invalid }
        self.name = name
        input = index.input
        echo = index.echo
    }
}
#endif
