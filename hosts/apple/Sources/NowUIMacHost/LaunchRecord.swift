#if os(macOS)
import Darwin
import Foundation

/// 本地安装记录的原子替换。独立目录由宿主按命名空间提供并保护，不得让其他写者绕过锁。
/// 原件真实性、最新修订、独占启动及新状态的合法性由受信宿主和 Rust 分别核对。
struct LaunchRecord {
    enum Failure: Error {
        case unavailable, busy, changed, denied, unconfirmed
    }

    let directory: URL
    private let limit = 1024 * 1024

    private func openDirectory() throws -> Int32 {
        guard directory.isFileURL else { throw Failure.unavailable }
        let folder = directory.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return open(path, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard folder >= 0 else { throw Failure.unavailable }
        return folder
    }

    private func sameDirectory(_ folder: Int32) -> Bool {
        guard let other = try? openDirectory() else { return false }
        defer { close(other) }
        var original = stat(), live = stat()
        return fstat(folder, &original) == 0 && fstat(other, &live) == 0
            && original.st_dev == live.st_dev && original.st_ino == live.st_ino
    }

    private func withWriter<T>(_ body: (Int32) throws -> T) throws -> T {
        let folder = try openDirectory()
        defer { close(folder) }
        // 目录本身不会随记录替换。只读核实也与替换互斥，且不会创建任何文件。
        guard flock(folder, LOCK_EX | LOCK_NB) == 0 else {
            throw errno == EWOULDBLOCK ? Failure.busy : Failure.unavailable
        }
        let result = try body(folder)
        // 原目录若已被移走，不能把旧句柄上的成功当成本次安装成功。
        guard sameDirectory(folder) else { throw Failure.unconfirmed }
        return result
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
            guard current() else { throw Failure.denied }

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
            guard current() else { throw Failure.denied }
            guard sameDirectory(folder) else { throw Failure.changed }
            guard renameat(folder, "pending", folder, "current") == 0 else { throw Failure.unconfirmed }
            guard fsync(folder) == 0 else { throw Failure.unconfirmed }
        }
    }
}
#endif
