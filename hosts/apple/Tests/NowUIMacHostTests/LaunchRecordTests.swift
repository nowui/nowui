#if os(macOS)
import Foundation
import Testing
@testable import NowUIMacHost

@Test
func launchRecordRequiresOriginalAndCurrentApproval() throws {
    let files = FileManager.default
    let folder = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try files.createDirectory(at: folder, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: folder) }

    let record = LaunchRecord(directory: folder)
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
    #expect(try LaunchRecord(directory: folder).inspect() == second)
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
#endif
