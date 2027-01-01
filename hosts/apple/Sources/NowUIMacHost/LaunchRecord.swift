#if os(macOS)
import Darwin
import Foundation
import os

/// 冷启、重开和恢复在读原件、判断中断之前取得独占，随后把同一份持有权移交窗口。
/// 受信宿主须固定每个命名空间的私有目录，另核原件真实性、最新修订和切换资格。
struct LaunchRecord: ~Copyable, Sendable {
    enum Failure: Error {
        case unavailable, busy, changed, denied, unconfirmed
    }

    private struct Access {
        var folder: FileHandle?
        var writing = false
    }

    let namespace: [UInt8]
    private let directory: URL
    private let access: OSAllocatedUnfairLock<Access>
    private let limit = 1024 * 1024

    init(directory: URL, namespace: [UInt8]) throws {
        guard namespace.count == 32 else { throw Failure.unavailable }
        let folder = try Self.openDirectory(directory)
        let owner = FileHandle(fileDescriptor: folder, closeOnDealloc: true)
        guard flock(folder, LOCK_EX | LOCK_NB) == 0 else {
            throw errno == EWOULDBLOCK ? Failure.busy : Failure.unavailable
        }
        guard Self.sameDirectory(directory, folder) else { throw Failure.changed }
        self.namespace = namespace
        self.directory = directory
        access = OSAllocatedUnfairLock(initialState: Access(folder: owner))
    }

    private static func openDirectory(_ directory: URL) throws -> Int32 {
        guard directory.isFileURL else { throw Failure.unavailable }
        let folder = directory.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return open(path, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard folder >= 0 else { throw Failure.unavailable }
        return folder
    }

    private static func sameDirectory(_ directory: URL, _ folder: Int32) -> Bool {
        guard let other = try? Self.openDirectory(directory) else { return false }
        defer { close(other) }
        var original = stat(), live = stat()
        return fstat(folder, &original) == 0 && fstat(other, &live) == 0
            && original.st_dev == live.st_dev && original.st_ino == live.st_ino
    }

    /// 仅证明本次持有的是原物理目录，不能替代安装和切换核准。
    var exclusive: Bool {
        guard let owner = access.withLock({ $0.folder }) else { return false }
        return Self.sameDirectory(directory, owner.fileDescriptor) && access.withLock { $0.folder === owner }
    }

    /// 旧观察票可以迟到，不能延长启动或再次写入。在途写者离开时才归还目录锁。
    func end() {
        access.withLock { $0.folder = nil }
    }

    private func withWriter<T>(_ body: (Int32) throws -> T) throws -> T {
        let owner = try access.withLock { state in
            guard let owner = state.folder else { throw Failure.denied }
            guard !state.writing else { throw Failure.busy }
            state.writing = true
            return owner
        }
        defer { access.withLock { $0.writing = false } }
        return try withExtendedLifetime(owner) {
            let folder = owner.fileDescriptor
            guard Self.sameDirectory(directory, folder) else { throw Failure.changed }
            let result = try body(folder)
            // 原目录若已被移走，不能把旧句柄上的成功当成本次安装成功。
            guard Self.sameDirectory(directory, folder) else { throw Failure.unconfirmed }
            return result
        }
    }

    private func read(_ folder: Int32) throws -> Data? {
        let fd = openat(folder, "current", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        if fd < 0 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw Failure.unavailable }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_size > 0, info.st_size <= limit else { throw Failure.unavailable }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        guard let data = try file.read(upToCount: limit + 1), data.count == info.st_size else {
            throw Failure.unavailable
        }
        return data
    }

    /// 提交失联后只读核实。缺失或无法核对时不得推断为首次安装。
    func inspect() throws -> Data {
        try withWriter { folder in
            guard let data = try read(folder) else { throw Failure.unavailable }
            // 前一次可能已替换但未确认目录同步。
            guard fsync(folder) == 0 else { throw Failure.unconfirmed }
            return data
        }
    }

    /// 仅首次获准安装可传 nil。expected 必须是独立核准的上一份原件，不得现读即信。
    /// 由宿主保持批准至写入结束。同步文件可能等待，应在主线程之外执行。
    func replace(expected: Data?, next: Data, current: () -> Bool) throws {
        guard !next.isEmpty, next.count <= limit else { throw Failure.unavailable }
        try withWriter { folder in
            guard try read(folder) == expected else { throw Failure.changed }
            guard current(), access.withLock({ $0.folder != nil }) else { throw Failure.denied }

            // 中断遗留的临时文件不能被采用。只有本写者可清理它。
            if unlinkat(folder, "pending", 0) != 0 && errno != ENOENT { throw Failure.unavailable }
            let file = openat(folder, "pending", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
            guard file >= 0 else { throw Failure.unavailable }
            defer {
                close(file)
                unlinkat(folder, "pending", 0)
            }
            let pending = FileHandle(fileDescriptor: file, closeOnDealloc: false)
            try pending.write(contentsOf: next)
            try pending.synchronize()
            guard current(), access.withLock({ $0.folder != nil }) else { throw Failure.denied }
            guard Self.sameDirectory(directory, folder) else { throw Failure.changed }
            guard renameat(folder, "pending", folder, "current") == 0 else { throw Failure.unconfirmed }
            guard fsync(folder) == 0 else { throw Failure.unconfirmed }
        }
    }
}
#endif
