#if os(macOS) || os(iOS)
import CNowUI
import Foundation

/// 每次挂载独占一个句柄。首帧和回填都须由原控件回读后确认。
@MainActor
package final class SwitchBinding {
    private let channel: Channel
    private var handle: OpaquePointer?
    package private(set) var frame: NowuiSwitchFrame
    package private(set) var name: String
    package var stopped: Bool { handle == nil }

    package init(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                 _ channel: Channel, display: UInt64, mount: UInt64) throws {
        var first = NowuiSwitchFrame()
        first.installation = approved.record
        first.target = channel.target
        first.display = display
        first.mount = mount
        let opened = try channel.openSwitch(manifest, page, frame: &first)
        let start = Int(first.label.offset)
        let end = start + Int(first.label.length)
        guard end <= page.count, let text = String(bytes: page[start..<end], encoding: .utf8) else {
            nowui_switch_release(opened)
            throw TextFailure.invalid
        }
        self.channel = channel
        handle = opened
        frame = first
        name = text
    }

    isolated deinit {
        if let handle { nowui_switch_release(handle) }
    }

    package func propose(_ checked: Bool, user: Bool) throws -> NowuiSwitchFrame {
        guard let handle else { throw TextFailure.unavailable }
        var next = frame
        try channel.proposeSwitch(handle, frame: &next, checked: checked, user: user)
        return next
    }

    package func confirm(_ next: NowuiSwitchFrame) throws {
        guard let handle else { throw TextFailure.unavailable }
        try channel.confirmSwitch(handle, frame: next)
        frame = next
    }

    package func stop() {
        guard let handle else { return }
        self.handle = nil
        name = ""
        nowui_switch_release(handle)
    }
}
#endif
