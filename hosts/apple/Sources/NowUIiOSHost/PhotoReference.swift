import Foundation

extension Selection where Value == NSItemProvider {
    func beginPhoto(_ origin: PhotoOrigin, check: @escaping @MainActor () -> PhotoOrigin?,
                    finish: @escaping @MainActor (PhotoTicket, PhotoReference?) -> Void) -> PhotoTicket? {
        begin(origin) { ticket, provider in
            finish(ticket, provider.map { PhotoReference(ticket, $0, check: check) })
        }
    }
}

/// 宿主保管系统原件。交给 SDK 的空标识须与本次引用一一对应。
@MainActor
public final class PhotoReference: CustomReflectable {
    // Swift 默认反射会公开私有存储，包括系统引用。
    public nonisolated var customMirror: Mirror { Mirror(self, children: [:]) }

    private let ticket: PhotoTicket
    private var provider: NSItemProvider?
    private var check: (@MainActor () -> PhotoOrigin?)?
    private var checking = false

    fileprivate init(_ ticket: PhotoTicket, _ provider: NSItemProvider,
                     check: @escaping @MainActor () -> PhotoOrigin?) {
        self.ticket = ticket
        self.provider = provider
        self.check = check
    }

    public func current(_ request: PhotoTicket) -> Bool {
        guard request === ticket, !checking, let check else { return false }
        checking = true
        defer { checking = false }
        guard check() == ticket.origin else {
            revoke()
            return false
        }
        return self.check != nil
    }

    /// 立即撤销使用资格，已在途的调用仍需逐份归还。
    public func revoke() { check = nil }

    /// SDK 结束出借且最后一份读者归还后，由原宿主调用。
    public func release() {
        revoke()
        provider = nil
    }

    isolated deinit { provider = nil }

    // 原生在途调用独立保活，未获准读取内容。此层不统计 SDK 读者。
    func borrow(_ request: PhotoTicket) -> Reader? {
        guard current(request), let provider else { return nil }
        return Reader(self, provider)
    }

    @MainActor
    final class Reader {
        private weak var owner: PhotoReference?
        private var provider: NSItemProvider?

        fileprivate init(_ owner: PhotoReference, _ provider: NSItemProvider) {
            self.owner = owner
            self.provider = provider
        }

        func current() -> Bool {
            guard let owner else { return false }
            return owner.current(owner.ticket) && provider != nil
        }

        func release() {
            owner = nil
            provider = nil
        }

        isolated deinit { provider = nil }
    }
}
