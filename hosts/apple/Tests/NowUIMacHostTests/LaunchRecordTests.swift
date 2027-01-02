#if os(macOS)
import Foundation
import Testing
@testable import NowUIMacHost

private func launchDirectory() throws -> URL {
    let files = FileManager.default
    let folder = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try files.createDirectory(at: folder, withIntermediateDirectories: false)
    return folder
}

@Test
func launchRecordRequiresOriginalAndCurrentApproval() throws {
    let folder = try launchDirectory()
    defer { try? FileManager.default.removeItem(at: folder) }

    let namespace = [UInt8](repeating: 1, count: 32)
    let record = try LaunchRecord(directory: folder, namespace: namespace)
    let held = record.exclusive
    #expect(held)
    let first = Data([1]), second = Data([2])
    #expect(throws: LaunchRecord.Failure.unavailable) { try record.inspect() }
    try record.replace(expected: nil, next: first) { true }
    #expect(throws: LaunchRecord.Failure.changed) {
        try record.replace(expected: nil, next: second) { true }
    }
    var checks = 0
    #expect(throws: LaunchRecord.Failure.denied) {
        try record.replace(expected: first, next: second) {
            checks += 1
            return checks == 1
        }
    }
    #expect(try record.inspect() == first)
    try record.replace(expected: first, next: second) { true }
    #expect(throws: LaunchRecord.Failure.busy) {
        _ = try LaunchRecord(directory: folder, namespace: namespace)
    }
    record.end()
    let stillHeld = record.exclusive
    #expect(!stillHeld)
    #expect(throws: LaunchRecord.Failure.denied) { try record.inspect() }
    let reopened = try LaunchRecord(directory: folder, namespace: namespace)
    #expect(try reopened.inspect() == second)
}

@Test
func endingLaunchKeepsTheWriterUntilItUnwinds() throws {
    let folder = try launchDirectory()
    defer { try? FileManager.default.removeItem(at: folder) }
    let namespace = [UInt8](repeating: 2, count: 32)
    let record = try LaunchRecord(directory: folder, namespace: namespace)
    let first = Data([1])
    try record.replace(expected: nil, next: first) { true }
    var checks = 0
    func current() -> Bool {
        checks += 1
        if checks == 2 {
            #expect(throws: LaunchRecord.Failure.busy) { try record.inspect() }
            record.end()
            #expect(throws: LaunchRecord.Failure.busy) {
                _ = try LaunchRecord(directory: folder, namespace: namespace)
            }
        }
        return true
    }
    #expect(throws: LaunchRecord.Failure.denied) {
        try record.replace(expected: first, next: Data([2]), current: current)
    }
    #expect(checks == 2)
    let reopened = try LaunchRecord(directory: folder, namespace: namespace)
    #expect(try reopened.inspect() == first)
}

@Test
func cancellationIsOrderedAgainstReplacement() throws {
    // 在两次短锁操作之间结束启动，不依赖线程调度或磁盘速度。
    var before = LaunchRecord.Access(folder: .nullDevice)
    let checking = try before.begin()
    let first = before.end()
    #expect(first === checking)
    #expect(throws: LaunchRecord.Failure.denied) { try before.beginReplacement() }
    #expect(throws: LaunchRecord.Failure.denied) { try before.finish(checking) }

    var after = LaunchRecord.Access(folder: .nullDevice)
    let replacing = try after.begin()
    try after.beginReplacement()
    #expect(throws: LaunchRecord.Failure.busy) { try after.begin() }
    let second = after.end()
    #expect(second === replacing)
    #expect(throws: LaunchRecord.Failure.unconfirmed) { try after.finish(replacing) }
    #expect(throws: LaunchRecord.Failure.denied) { try after.begin() }
}

@Test
func failedReplacementKeepsTheOriginalRecordForInspection() throws {
    let folder = try launchDirectory()
    defer { try? FileManager.default.removeItem(at: folder) }
    let namespace = [UInt8](repeating: 4, count: 32)
    let record = try LaunchRecord(directory: folder, namespace: namespace)
    let original = Data([1])
    try record.replace(expected: nil, next: original) { true }
    var checks = 0
    func approve() -> Bool {
        checks += 1
        if checks == 2 {
            // 使实际改名失败，核对失败后原写者和重开者读到的记录。
            do { try FileManager.default.removeItem(at: folder.appendingPathComponent("pending")) }
            catch { Issue.record(error); return false }
        }
        return true
    }
    #expect(throws: LaunchRecord.Failure.unconfirmed) {
        try record.replace(expected: original, next: Data([2]), current: approve)
    }
    #expect(try record.inspect() == original)
    record.end()
    let reopened = try LaunchRecord(directory: folder, namespace: namespace)
    #expect(try reopened.inspect() == original)
}

@Test
func launchBindingChecksTheOriginalPresentation() throws {
    let id = String(repeating: "a", count: 64)
    func install(_ generation: UInt64) throws -> TextInstallation {
        try #require(TextInstallation(generation: generation, manifestSHA256: [UInt8](repeating: 1, count: 32),
                                      buildID: id, sdkABI: id, theme: id))
    }
    let original = try install(3)
    let launch = LaunchBinding(namespace: [UInt8](repeating: 2, count: 32), serial: 1,
                               installation: original, window: 4, windowGeneration: 5, display: 6)
    func stamp(_ installation: TextInstallation, _ window: UInt64, _ generation: UInt64,
               _ display: UInt64) -> FirstFrame.Stamp {
        .init(installation: installation, window: window, windowGeneration: generation,
              display: display, mount: 1, environment: 1, revision: 1)
    }
    let old = try install(2)
    #expect(launch.matches(stamp(original, 4, 5, 6)))
    #expect(!launch.matches(stamp(old, 4, 5, 6)))
    #expect(!launch.matches(stamp(original, 9, 5, 6)))
    #expect(!launch.matches(stamp(original, 4, 9, 6)))
    #expect(!launch.matches(stamp(original, 4, 5, 9)))
}

@Test @MainActor
func launchApprovalIsBoundBeforeObservationAndUsedOnce() throws {
    let id = String(repeating: "b", count: 64)
    let installation = try #require(TextInstallation(generation: 1, manifestSHA256: [UInt8](repeating: 2, count: 32),
                                                     buildID: id, sdkABI: id, theme: id))
    let binding = LaunchBinding(namespace: [UInt8](repeating: 3, count: 32), serial: 4,
                                installation: installation, window: 5, windowGeneration: 6, display: 7)
    let stamp = FirstFrame.Stamp(installation: installation, window: 5, windowGeneration: 6, display: 7,
                                 mount: 8, environment: 9, revision: 1)
    let approved = Data([1, 2])
    let folder = try launchDirectory()
    defer { try? FileManager.default.removeItem(at: folder) }
    func probe(_ namespace: [UInt8]) throws -> LaunchProbe {
        let record = try LaunchRecord(directory: folder, namespace: namespace)
        return try LaunchProbe(binding, record: record) { launch, frame, revision in
            launch.serial == binding.serial && frame == stamp && revision == 10 ? approved : nil
        }
    }
    #expect(throws: LaunchRecord.Failure.denied) { try probe([UInt8](repeating: 4, count: 32)) }
    let pending = try probe(binding.namespace)
    #expect(throws: LaunchRecord.Failure.busy) { try probe(binding.namespace) }
    #expect(pending.confirms(stamp, revision: 10, original: approved))
    #expect(!pending.confirms(stamp, revision: 10, original: approved))
    pending.cancel()
    let wrongRevision = try probe(binding.namespace)
    #expect(!wrongRevision.confirms(stamp, revision: 9, original: approved))
    wrongRevision.cancel()
    let wrongRecord = try probe(binding.namespace)
    #expect(!wrongRecord.confirms(stamp, revision: 10, original: Data([2])))
    wrongRecord.cancel()
    let stopped = try probe(binding.namespace)
    stopped.cancel()
    let next = try probe(binding.namespace)
    #expect(throws: LaunchRecord.Failure.denied) { try pending.inspect() }
    #expect(!stopped.confirms(stamp, revision: 10, original: approved))
    #expect(next.confirms(stamp, revision: 10, original: approved))
}
#endif
