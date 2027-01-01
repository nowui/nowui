/// 由受信宿主按发起控件的实际绑定给出。重绑不可复用旧代次。
public struct PhotoOrigin: Equatable, Sendable {
    let installation, display, instance, mount, action: UInt64

    public init?(installation: UInt64, display: UInt64, instance: UInt64, mount: UInt64, action: UInt64) {
        guard installation > 0, display > 0, instance > 0, mount > 0, action > 0 else { return nil }
        self.installation = installation
        self.display = display
        self.instance = instance
        self.mount = mount
        self.action = action
    }
}

/// 一次登记的身份。即使来源相同也不能复用，票本身不持有窗口或照片。
public final class PhotoTicket: Sendable {
    let origin: PhotoOrigin
    fileprivate init(_ origin: PhotoOrigin) { self.origin = origin }
}

/// 只由本次 present 的完成块持有。UIKit 放弃完成块时按未完成收尾。
@MainActor
final class PhotoPresentation {
    private var resolve: (@MainActor (Bool) -> Void)?

    init(_ resolve: @escaping @MainActor (Bool) -> Void) {
        self.resolve = resolve
    }

    func appeared() {
        let callback = resolve
        resolve = nil
        callback?(true)
    }

    isolated deinit { resolve?(false) }
}

/// 每个窗口独占一次系统选择。取消使结果失效，原选择器实际结束前不接受下一次。
@MainActor
final class Selection<Value: AnyObject> {
    private enum Phase { case presenting, presented, dismissing }
    private var phase = Phase.presenting
    private(set) var pending: PhotoTicket?
    private var finish: (@MainActor (PhotoTicket, Value?) -> Void)?
    private var cancelled = false
    private var closed = false

    var awaitingResult: Bool { pending != nil && phase == .presented }
    var dismissing: Bool { pending != nil && phase == .dismissing }

    func begin(_ origin: PhotoOrigin, finish: @escaping @MainActor (PhotoTicket, Value?) -> Void) -> PhotoTicket? {
        guard !closed, pending == nil else { return nil }
        let ticket = PhotoTicket(origin)
        pending = ticket
        self.finish = finish
        phase = .presenting
        cancelled = false
        return ticket
    }

    // 以下三个入口只在本次需要发起 UIKit 收回时返回 true。
    func presented(_ ticket: PhotoTicket) -> Bool {
        guard ticket === pending, phase == .presenting else { return false }
        phase = .presented
        return cancelled && beginDismissal(ticket)
    }

    func cancel(_ ticket: PhotoTicket) -> Bool {
        guard ticket === pending else { return false }
        cancelled = true
        return phase == .presented && beginDismissal(ticket)
    }

    func beginDismissal(_ ticket: PhotoTicket) -> Bool {
        guard ticket === pending, finish != nil, !dismissing else { return false }
        guard awaitingResult else {
            cancelled = true
            return false
        }
        phase = .dismissing
        return true
    }

    func close() {
        closed = true
        if let pending { settle(pending, nil) { nil } }
    }

    func settle(_ ticket: PhotoTicket, _ value: Value?, current: () -> PhotoOrigin?) {
        guard ticket === pending, let finish else { return }
        // 先取走唯一回调。核权或回调重入仍不能开始另一笔。
        self.finish = nil
        defer { pending = nil }
        guard let value, !closed, !cancelled, current() == ticket.origin, !closed, !cancelled else {
            finish(ticket, nil)
            return
        }
        finish(ticket, value)
    }
}
