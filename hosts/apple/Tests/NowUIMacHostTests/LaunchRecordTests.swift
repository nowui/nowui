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
#endif
