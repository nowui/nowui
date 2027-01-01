#if os(macOS)
import Foundation
import CNowUI

/// 宿主从同一份已核准的启动记录和实际窗口取得，须在挂载前固定。
struct LaunchBinding: Sendable {
    let namespace: [UInt8]
    let serial: UInt64
    let installation: TextInstallation
    let window, windowGeneration, display: UInt64

    func matches(_ stamp: FirstFrame.Stamp) -> Bool {
        stamp.installation == installation && stamp.window == window &&
        stamp.windowGeneration == windowGeneration && stamp.display == display
    }

    func check(_ step: FirstFrame.Step, revision: UInt64, previous: Data, next: Data) throws {
        guard namespace.count == 32, let before = UInt32(exactly: previous.count),
              let after = UInt32(exactly: next.count) else { throw TextFailure.invalid }
        let code = switch step {
        case .mounted: NOWUI_MOUNTED
        case .drawn: NOWUI_DRAWN
        case .afterFrame: NOWUI_AFTER_FRAME
        }
        var record = installation.record
        let size = record.size
        let status = previous.withUnsafeBytes { a in
            next.withUnsafeBytes { b in
                nowui_macos_check_launch_step(
                    &record, size, namespace, serial, window, revision, UInt32(code),
                    a.bindMemory(to: UInt8.self).baseAddress, before,
                    b.bindMemory(to: UInt8.self).baseAddress, after)
            }
        }
        guard status == NOWUI_OK else { throw TextFailure.native(status) }
    }
}

extension FirstFrame.Observation {
    /// next 必须来自同一受信方的 State::health。后台写入时逐次核本票的原窗、资格和连续性。
    /// 确认不明时只重读核实，不解除探测期限制。
    consuming func persist(to record: LaunchRecord, next: Data, current: (borrowing Self) -> Bool) throws {
        try binding.check(step, revision: revision, previous: previous, next: next)
        try record.replace(expected: previous, next: next) { current(self) }
    }
}
#endif
