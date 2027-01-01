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

/// 每个窗口独占一次系统选择。取消使结果失效，原选择器实际结束前不接受下一次。
@MainActor
final class Selection<Value: AnyObject> {
    final class Ticket {
        fileprivate let origin: PhotoOrigin
        fileprivate init(_ origin: PhotoOrigin) { self.origin = origin }
    }

    private var pending: Ticket?
    private var finish: (@MainActor (Value?) -> Void)?
    private(set) var cancelled = false
    private var closed = false

    func begin(_ origin: PhotoOrigin, finish: @escaping @MainActor (Value?) -> Void) -> Ticket? {
        guard !closed, pending == nil else { return nil }
        let ticket = Ticket(origin)
        pending = ticket
        self.finish = finish
        cancelled = false
        return ticket
    }

    func cancel() {
        cancelled = true
    }

    func close() {
        closed = true
        if let pending { settle(pending, nil) { nil } }
    }

    func settle(_ ticket: Ticket, _ value: Value?, current: () -> PhotoOrigin?) {
        guard ticket === pending, let finish else { return }
        // 先取走唯一回调。核权或回调重入仍不能开始另一笔。
        self.finish = nil
        defer { pending = nil }
        guard let value, !closed, !cancelled, current() == ticket.origin, !closed, !cancelled else {
            finish(nil)
            return
        }
        finish(value)
    }
}
