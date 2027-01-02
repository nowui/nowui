#if os(macOS)
import AppKit
import CNowUI

/// 只接受本次两页的受信宿主事实。激活、会话和实际退栈由宿主独立确认。
final class RouteResultRoot: NSStackView {
    enum Outcome { case failed, cancelled, confirmed }

    final class Action {
        fileprivate(set) var sequence: UInt64?
        fileprivate init() {}
    }

    final class Visit {
        let action: Action
        let source, entry, display: UInt64
        let page: UInt32

        init(action: Action, source: UInt64, entry: UInt64, display: UInt64, page: UInt32) {
            self.action = action
            self.source = source
            self.entry = entry
            self.display = display
            self.page = page
        }
    }

    final class Preview {
        fileprivate let outcome: Outcome
        fileprivate init(_ outcome: Outcome) { self.outcome = outcome }
    }

    let button = NSButton(title: "", target: nil, action: nil)
    let output = NSTextField(wrappingLabelWithString: "")
    let source, mount, revision: UInt64
    private(set) var display: UInt64
    private(set) var index: NowuiRouteResultIndex
    private(set) var action = Action()
    private(set) var visit: Visit?
    private(set) var preview: Preview?
    private(set) var targetButton: NSButton?
    private(set) var outcome: Outcome?
    private(set) var failure: Error?
    private var wait: NowuiRouteFrame?
    private var owner: (@MainActor () -> Bool?)?
    private var lifetime: ControlLifetime?
    private var title, input, value, state: String
    private var busy = true
    var active: Bool { owner != nil }
    var pending: UInt64? { wait?.action }

    init(_ index: NowuiRouteResultIndex, _ entry: [UInt8], _ detail: [UInt8],
         _ lifetime: ControlLifetime, source: UInt64, display: UInt64, mount: UInt64, revision: UInt64,
         owner: @escaping @MainActor () -> Bool?) throws {
        self.index = index
        self.lifetime = lifetime
        self.source = source
        self.display = display
        self.mount = mount
        self.revision = revision
        self.owner = owner
        state = try index.initial.string(in: entry)
        title = try index.title.string(in: entry)
        input = try index.input.string(in: entry)
        value = try index.value.string(in: detail)
        super.init(frame: .zero)
        orientation = .vertical
        detachesHiddenViews = false
        button.title = title
        button.identifier = .init(String(index.button))
        output.identifier = .init(String(index.read))
        output.stringValue = state
        addArrangedSubview(button)
        addArrangedSubview(output)
    }

    required init?(coder: NSCoder) { nil }

    override func viewWillMove(toWindow other: NSWindow?) {
        if window != nil && window !== other { stop() }
        super.viewWillMove(toWindow: other)
    }

    override func willRemoveSubview(_ view: NSView) {
        if view === button || view === output || view === targetButton { stop() }
        super.willRemoveSubview(view)
    }

    func stop() {
        guard active else { return }
        owner = nil
        if let wait, let channel = lifetime?.channel, !channel.stopped {
            do { try channel.routeStep(NOWUI_ROUTE_DROP, wait) }
            catch { failure = error }
        }
        wait = nil
        visit = nil
        preview = nil
        outcome = nil
        lifetime = nil
        isHidden = true
        button.isEnabled = false
        button.title = ""
        output.stringValue = ""
        targetButton?.isEnabled = false
        targetButton?.title = ""
        targetButton = nil
        index = .init()
        state = ""
        title = ""
        input = ""
        value = ""
    }

    private func attached(_ item: NSButton, _ text: String, _ id: UInt32) -> Bool {
        item.superview === self && item.window === window && item.target == nil && item.action == nil
            && item.identifier?.rawValue == String(id) && item.title.utf8.elementsEqual(text.utf8)
    }

    private func current(starting: Bool = false) -> Bool {
        guard let available = owner?(), active, lifetime?.channel.stopped == false, let window,
              window.contentView === self, !isHidden,
              attached(button, title, index.button), button.isEnabled == (wait == nil),
              output.superview === self, output.window === window, output.identifier?.rawValue == String(index.read),
              output.stringValue.utf8.elementsEqual(state.utf8),
              button.isHidden == (targetButton != nil), output.isHidden == button.isHidden
        else { stop(); return false }
        if let targetButton {
            guard attached(targetButton, input, index.finish_button), !targetButton.isHidden, targetButton.isEnabled
            else { stop(); return false }
        }
        return starting || (available && window.attachedSheet == nil)
    }

    private func visible(_ item: NSButton) -> Bool {
        !item.isHiddenOrHasHiddenAncestor && !item.bounds.isEmpty && item.visibleRect.contains(item.bounds)
            && item.fittingSize.width <= bounds.width && item.fittingSize.height <= bounds.height
    }

    func start() throws {
        window?.layoutIfNeeded()
        guard current(starting: true), visible(button) else { throw TextFailure.unavailable }
        busy = false
    }

    private func register(_ step: Int, _ frame: NowuiRouteFrame) throws {
        guard let channel = lifetime?.channel else { throw TextFailure.unavailable }
        do { try channel.routeStep(step, frame) }
        catch { stop(); throw error }
        wait = frame
    }

    func offer(_ sender: NSButton, from original: Action,
               authorized: (UInt32, UInt32) -> Bool) throws -> UInt64? {
        guard !busy, wait == nil, sender === button, original === action, let channel = lifetime?.channel
        else { return nil }
        busy = true
        defer {
            if wait == nil { action = Action() }
            busy = false
        }
        guard current(), visible(button) else { return nil }
        let allowed = authorized(index.navigation, index.destination)
        guard current(), allowed, visible(button) else { return nil }
        let (_, sequence) = try channel.click(source: UInt64(index.navigation), mount: mount,
            micros: Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000))
        var frame = NowuiRouteFrame()
        frame.target = channel.target
        frame.source = source
        frame.display = display
        frame.mount = mount
        frame.revision = revision
        frame.action = sequence
        frame.navigation = index.navigation
        frame.destination = index.destination
        frame.finish_route = index.finish
        try register(NOWUI_ROUTE_BEGIN, frame)
        original.sequence = sequence
        outcome = nil
        button.isEnabled = false
        guard current(), authorized(index.navigation, index.destination), current(), visible(button)
        else { stop(); return nil }
        return sequence
    }

    func present(_ next: Visit, authorized: (Visit) -> Bool,
                 mounted: (Visit, NSButton) -> Bool) throws -> Bool {
        guard !busy, var frame = wait, frame.entry == 0, next.action === action,
              next.action.sequence == frame.action, next.source == source,
              next.entry != 0, next.entry != source, next.display > display, next.page == index.destination
        else { return false }
        busy = true
        defer { busy = false }
        guard current(), visible(button) else { return false }
        let allowed = authorized(next)
        guard current(), allowed, visible(button) else { return false }
        let target = NSButton(title: input, target: nil, action: nil)
        target.identifier = .init(String(index.finish_button))
        targetButton = target
        button.isHidden = true
        output.isHidden = true
        addArrangedSubview(target)
        window?.layoutIfNeeded()
        guard current() else { stop(); return false }
        let shown = visible(target) && mounted(next, target)
        guard current(), authorized(next), current() else { stop(); return false }
        guard shown, visible(target) else {
            // 没有展示事实，仍等待原动作，不把临时放不下或尚未确认当作打开失败。
            restoreSource(target)
            _ = current()
            return false
        }
        frame.entry = next.entry
        frame.shown = next.display
        try register(NOWUI_ROUTE_SHOW, frame)
        visit = next
        display = next.display
        return true
    }

    private func restoreSource(_ target: NSButton) {
        targetButton = nil
        visit = nil
        preview = nil
        target.removeFromSuperview()
        target.isEnabled = false
        target.title = ""
        button.isHidden = false
        output.isHidden = false
        window?.layoutIfNeeded()
    }

    func beginBack(_ origin: Visit) -> Preview? {
        guard !busy, preview == nil, visit === origin else { return nil }
        busy = true
        defer { busy = false }
        guard current() else { return nil }
        let token = Preview(.cancelled)
        preview = token
        return token
    }

    func cancelBack(_ token: Preview) {
        guard !busy, preview === token, token.outcome == .cancelled else { return }
        busy = true
        defer { busy = false }
        if current() { preview = nil }
    }

    func finish(_ sender: NSButton, in origin: Visit, authorized: (Visit) -> Bool) throws -> Preview? {
        guard !busy, preview == nil, visit === origin, sender === targetButton, var frame = wait,
              let channel = lifetime?.channel else { return nil }
        busy = true
        defer { busy = false }
        guard current(), visible(sender) else { return nil }
        let allowed = authorized(origin)
        guard current(), allowed, visible(sender) else { return nil }
        let (_, sequence) = try channel.click(source: UInt64(index.finish), mount: mount,
            micros: Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000))
        frame.finish = sequence
        try register(NOWUI_ROUTE_FINISH, frame)
        guard current(), authorized(origin), current(), visible(sender) else { stop(); return nil }
        let token = Preview(.confirmed)
        preview = token
        return token
    }

    func returnToSource(_ token: Preview, display next: UInt64, authorized: (Visit) -> Bool,
                        returned: @escaping @MainActor (Visit, NSButton, UInt64, Outcome) -> Bool) throws -> Bool {
        guard !busy, preview === token, let origin = visit, let target = targetButton, next > display,
              var frame = wait else { return false }
        busy = true
        defer { busy = false }
        guard current() else { return false }
        let allowed = authorized(origin)
        guard current(), allowed, button.fittingSize.width <= bounds.width else { return false }
        restoreSource(target)
        display = next
        let check: @MainActor () -> Bool = { [weak self] in
            guard let self, display == next, target.window == nil, target.superview == nil else { return false }
            return returned(origin, button, next, token.outcome) && target.window == nil && target.superview == nil
        }
        frame.returned = next
        return try settle(frame, token.outcome, check)
    }

    func fail(_ original: Action, authorized: @escaping @MainActor () -> Bool) throws -> Bool {
        guard !busy, action === original, let wait, wait.entry == 0, original.sequence == wait.action
        else { return false }
        busy = true
        defer { busy = false }
        return try settle(wait, .failed, authorized)
    }

    private func settle(_ frame: NowuiRouteFrame, _ expected: Outcome,
                        _ valid: @escaping @MainActor () -> Bool) throws -> Bool {
        guard current(), visible(button), valid(), current(), visible(button) else { stop(); return false }
        try register(NOWUI_ROUTE_SETTLE, frame)
        action = Action()
        Task { @MainActor [weak self] in
            guard let self, let channel = lifetime?.channel, wait?.action == frame.action else { return }
            busy = true
            defer { busy = false }
            guard current(), visible(button) else { stop(); return }
            let result: UInt32
            do { result = try channel.routeStep(NOWUI_ROUTE_TAKE, frame) }
            catch { failure = error; stop(); return }
            wait = nil
            button.isEnabled = true
            let code = expected == .confirmed ? NOWUI_ROUTE_CONFIRMED :
                (expected == .cancelled ? NOWUI_ROUTE_CANCELLED : NOWUI_ROUTE_FAILED)
            guard result == code, current(), valid(), current(), visible(button) else { stop(); return }
            if expected == .confirmed {
                state = value
                output.stringValue = state
                guard current() else { stop(); return }
            }
            outcome = expected
        }
        return true
    }
}
#endif
