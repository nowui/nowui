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

/// 每次 observeLaunch 独占一个实例。受信方在主线程按原启动、实际帧和最新修订返回
/// 已确认持久且仍获准的原件。无法独立确认时返回 nil，不得直接采信本地文件。
final class LaunchProbe: Sendable {
    typealias Authority = @MainActor @Sendable (LaunchBinding, FirstFrame.Stamp, UInt64) -> Data?
    let binding: LaunchBinding
    fileprivate let record: LaunchRecord
    @MainActor private var authority: Authority?

    @MainActor init(_ binding: LaunchBinding, record: consuming LaunchRecord,
                    authority: @escaping Authority) throws {
        guard binding.namespace == record.namespace, record.exclusive else { throw LaunchRecord.Failure.denied }
        self.binding = binding
        self.record = record
        self.authority = authority
    }

    struct Confirmation: ~Copyable, Sendable {
        fileprivate let probe: LaunchProbe
        fileprivate let stamp: FirstFrame.Stamp
        fileprivate let revision: UInt64
        fileprivate let original: Data

        func belongs(to owner: LaunchProbe, stamp actual: FirstFrame.Stamp) -> Bool {
            probe === owner && stamp == actual
        }

        @MainActor func authorized() -> Bool {
            probe.confirms(stamp, revision: revision, original: original)
        }
    }

    @MainActor func cancel() {
        authority = nil
        record.end()
    }

    /// 票据交写前保留 probe，确认不明时仍能在原锁下只读核对。
    func inspect() throws -> Data { try record.inspect() }

    @MainActor func confirms(_ stamp: FirstFrame.Stamp, revision: UInt64, original: Data) -> Bool {
        guard binding.matches(stamp), let check = authority, record.exclusive else { return false }
        authority = nil
        return check(binding, stamp, revision) == original && record.exclusive
    }
}

extension FirstFrame.Observation {
    /// next 必须来自同一受信方的 State::health。后台写入时逐次核本票的原窗、资格和连续性。
    /// 确认不明时只重读核实，不解除探测期限制。
    consuming func persist(next: Data, current: (borrowing Self) -> Bool) throws -> LaunchProbe.Confirmation? {
        try binding.check(step, revision: revision, previous: previous, next: next)
        try probe.record.replace(expected: previous, next: next) { current(self) }
        guard step == .afterFrame else { return nil }
        guard try probe.inspect() == next else { throw LaunchRecord.Failure.changed }
        // Rust 已逐字节核对 advance 的结果，修订溢出时不会写入。
        return .init(probe: probe, stamp: stamp, revision: revision + 1, original: next)
    }
}
#endif
