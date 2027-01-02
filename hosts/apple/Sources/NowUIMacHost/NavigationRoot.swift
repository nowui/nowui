#if os(macOS)
import AppKit
import CNowUI

// 原件移出后再挂回也不能沿用原展示资格。
private final class NavigationLabel: NSTextField {
    weak var root: NavigationRoot?

    override func viewWillMove(toSuperview parent: NSView?) {
        if superview != nil, parent !== superview, root?.field === self { root?.stop() }
        super.viewWillMove(toSuperview: parent)
    }
}

/// 仅供受信宿主核对无结果导航。系统激活与实际展示由宿主独立确认。
final class NavigationRoot: NSView {
    /// 每次交接只认原动作。明确取消后，同一按钮的新动作也不能复用旧票。
    final class Action {
        fileprivate init() {}
    }

    // 原交接和目标条目分开核对。同一页面重新进入也须使用新的条目。
    struct Visit {
        let action: Action
        let source: UInt64   // 发起动作时的展示代
        let entry: UInt64    // 受信宿主分配的目标条目
        let display: UInt64  // 目标的新展示代
        let page: UInt32     // 页块中的目标页引用
    }

    final class Preview {
        fileprivate init() {}
    }

    private(set) var visit: Visit?
    private(set) var field: NSTextField?
    private(set) var preview: Preview?
    private var atSource: Bool { visit == nil }
    private var enabled: Bool { atSource && index.disabled == 0 && pending == nil }
    private var loading: Bool { atSource && (index.loading != 0 || pending != nil) }

    let button = NSButton(title: "", target: nil, action: nil)
    let indicator = NSProgressIndicator()
    private(set) var display: UInt64
    let mount: UInt64
    private(set) var index: NowuiNavigationIndex
    private(set) var parameter, argument: String
    private(set) var action = Action()
    private(set) var pending: UInt64?
    private let row = NSStackView()
    private let viewport = NSScrollView()
    private let lifetime: ControlLifetime
    private var title: String
    // 原挂载失效时停止。换根或系统决定期间只暂停交接。
    private var owner: (@MainActor () -> Bool?)?
    private var busy = true
    var active: Bool { owner != nil }

    init(_ index: NowuiNavigationIndex, _ entry: [UInt8], _ detail: [UInt8],
         _ lifetime: ControlLifetime, display: UInt64, mount: UInt64,
         available: NSSize, owner: @escaping @MainActor () -> Bool?) throws {
        self.index = index
        self.lifetime = lifetime
        self.display = display
        self.mount = mount
        self.owner = owner
        title = try index.button.string(in: entry)
        argument = try index.argument.string(in: entry)
        parameter = try index.parameter.string(in: detail)
        super.init(frame: .zero)
        button.identifier = .init(String(index.button.reference))
        button.title = title
        button.bezelStyle = .flexiblePush
        button.isEnabled = false
        indicator.style = .spinning
        indicator.controlSize = .small
        indicator.isIndeterminate = true
        indicator.isDisplayedWhenStopped = false
        indicator.setAccessibilityLabel("加载中")
        indicator.sizeToFit()
        row.spacing = 8
        row.detachesHiddenViews = false
        row.addArrangedSubview(button)
        row.addArrangedSubview(indicator)
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        viewport.isHidden = true
        viewport.drawsBackground = false
        viewport.hasVerticalScroller = true
        viewport.autoresizingMask = [.width, .height]
        addSubview(viewport)
        NSLayoutConstraint.activate([
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 40),
            row.centerXAnchor.constraint(equalTo: centerXAnchor),
            row.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        guard fits(available) else { throw TextFailure.unavailable }
    }

    required init?(coder: NSCoder) { nil }

    // 按完整标题和常驻进度槽决定是否换行，不随忙碌状态改位置。
    private func fits(_ size: NSSize) -> Bool {
        let width = button.fittingSize.width + row.spacing + indicator.fittingSize.width
        let direction: NSUserInterfaceLayoutOrientation = size.width >= width ? .horizontal : .vertical
        if row.orientation != direction { row.orientation = direction }
        let need = row.fittingSize
        return need.width <= size.width && need.height <= size.height
    }

    override func setFrameSize(_ size: NSSize) {
        super.setFrameSize(size)
        guard active else { return }
        let hidden = !fits(bounds.size)
        if hidden && !row.isHidden && pending == nil { action = Action() }
        row.isHidden = !viewport.isHidden || hidden
        sizeText()
    }

    override func viewWillMove(toWindow other: NSWindow?) {
        if window != nil && window !== other { stop() }
        super.viewWillMove(toWindow: other)
    }

    func stop() {
        guard active else { return }
        owner = nil
        visit = nil
        preview = nil
        eraseTarget(detach: false)
        pending = nil
        index = .init()
        title = ""
        argument = ""
        parameter = ""
        clear()
    }

    private func clear() {
        isHidden = true
        button.isEnabled = false
        button.identifier = nil
        button.title = ""
        indicator.stopAnimation(nil)
        indicator.isHidden = true
        indicator.setAccessibilityLabel(nil)
    }

    private func apply() {
        defer { if !active { clear() } }
        let progress = loading
        button.isEnabled = enabled
        indicator.isHidden = !progress
        if progress { indicator.startAnimation(nil) } else { indicator.stopAnimation(nil) }
    }

    private func current(starting: Bool = false, returning: Bool = false) -> Bool {
        guard let available = owner?(), active, let window,
              window.contentView === self, !isHidden, !lifetime.channel.stopped,
              row.superview === self, button.superview === row, indicator.superview === row, !button.isHidden,
              button.target == nil, button.action == nil, button.identifier?.rawValue == String(index.button.reference),
              button.title.utf8.elementsEqual(title.utf8),
              button.isEnabled == enabled, indicator.isHidden == !loading, active
        else { stop(); return false }
        if !atSource {
            guard let field, returning || row.isHidden, attached(field, hidden: returning)
            else { stop(); return false }
        }
        return starting || available
    }

    func start() throws {
        apply()
        window?.layoutIfNeeded()
        guard current(starting: true), !row.isHidden else { throw TextFailure.unavailable }
        busy = false
    }

    /// 仅在原动作交给窗口通道后返回实际取件序号。待定与失联都不能重发。
    func offer(_ sender: NSButton, from original: Action,
               authorized: (UInt32, UInt32) -> Bool) throws -> UInt64? {
        guard active, !busy, atSource, sender === button, original === action, pending == nil else { return nil }
        busy = true
        defer {
            if pending == nil { action = Action() }
            busy = false
        }
        guard current(), original === action, index.disabled == 0, !row.isHidden else { return nil }
        let allowed = authorized(index.navigation, index.destination)
        guard current(), original === action, allowed, !row.isHidden else { return nil }
        let (_, sequence) = try lifetime.channel.click(
            source: UInt64(index.navigation), mount: mount,
            micros: Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000))
        guard current(), original === action, !row.isHidden else { return nil }
        pending = sequence
        apply()
        guard current(), authorized(index.navigation, index.destination), current() else {
            stop()
            return nil
        }
        guard !row.isHidden else {
            // 还未交给宿主。临时缩窗撤销本次交接，保留来源。
            pending = nil
            apply()
            _ = current()
            return nil
        }
        return sequence
    }

    /// 只有本次明确取消或拒绝才恢复。换根或撤权直接停止，不当作目标页展示。
    func cancel(_ original: Action) {
        guard active, !busy, action === original, pending != nil else { return }
        busy = true
        defer { busy = false }
        guard current() else { return }
        pending = nil
        action = Action()
        apply()
        _ = current()
    }

    override func willRemoveSubview(_ view: NSView) {
        if view === viewport || view === row { stop() }
        super.willRemoveSubview(view)
    }

    // 按实际可用宽度重排。能否完整放在一个视口里与原挂载资格无关。
    private func sizeText() {
        guard let label = field, let cell = label.cell else { return }
        let width = max(1, floor(viewport.contentSize.width))
        guard label.frame.width != width || label.frame.height == 0 else { return }
        let box = NSRect(x: 0, y: 0, width: width, height: .greatestFiniteMagnitude)
        let height = ceil(cell.cellSize(forBounds: box).height)
        label.setFrameSize(NSSize(width: width, height: max(1, height)))
    }

    private func attached(_ label: NSTextField, hidden: Bool = false) -> Bool {
        guard let window, field === label else { return false }
        return viewport.superview === self && viewport.documentView === label && label.window === window
            && viewport.isHidden == hidden && label.isHidden == hidden
            && label.identifier?.rawValue == String(index.read)
            && label.stringValue.utf8.elementsEqual(argument.utf8)
    }

    private func hideText(_ hidden: Bool) {
        viewport.isHidden = hidden
        field?.isHidden = hidden
    }

    private func eraseTarget(detach: Bool = true) {
        let old = field
        field = nil
        viewport.isHidden = true
        old?.isHidden = true
        old?.identifier = nil
        old?.stringValue = ""
        if detach { viewport.documentView = nil }
    }

    /// 无结果。独立核准目标条目，在原窗实际挂载后才推进展示代。
    func present(_ next: Visit, authorized: (Visit) -> Bool,
                 mounted: (Visit, NSTextField) -> Bool) -> Bool {
        guard active, !busy, atSource, pending != nil, next.action === action,
              next.entry != 0, next.source == display, next.display > display,
              next.page == index.destination else { return false }
        busy = true
        defer { busy = false }
        guard current() else { return false }
        let acceptedEntry = authorized(next)
        guard current(), acceptedEntry else { return false }
        let label = NavigationLabel(wrappingLabelWithString: argument)
        label.identifier = .init(String(index.read))
        label.maximumNumberOfLines = 0
        label.lineBreakMode = .byCharWrapping
        label.isSelectable = false
        label.isHidden = true
        label.frame = .zero
        field = label
        viewport.documentView = label
        label.root = self
        sizeText()
        label.scroll(.zero)
        guard current(), authorized(next), current(), attached(label, hidden: true) else { stop(); return false }
        row.isHidden = true
        hideText(false)
        window?.layoutIfNeeded()
        guard current(), attached(label), row.isHidden else { stop(); return false }
        let accepted = !label.visibleRect.isEmpty && mounted(next, label)
        guard current(), authorized(next), current(), attached(label), row.isHidden else { stop(); return false }
        guard accepted, !label.visibleRect.isEmpty else {
            eraseTarget()
            row.isHidden = !fits(bounds.size)
            _ = current()
            return false
        }
        visit = next
        action = Action()
        display = next.display
        pending = nil
        apply()
        return current()
    }

    func beginBack() -> Preview? {
        guard active, !busy, preview == nil, !atSource else { return nil }
        busy = true
        defer { busy = false }
        guard current() else { return nil }
        let token = Preview()
        preview = token
        return token
    }

    func cancelBack(_ token: Preview) {
        guard active, !busy, preview === token else { return }
        busy = true
        defer { busy = false }
        if current() { preview = nil }
    }

    func returnToSource(_ token: Preview, display next: UInt64, authorized: (Visit) -> Bool,
                        mounted: (Visit, NSButton) -> Bool) -> Bool {
        guard active, !busy, preview === token, let origin = visit, next > display else { return false }
        busy = true
        defer { busy = false }
        guard current(), fits(bounds.size) else { return false }
        let canReturn = authorized(origin)
        guard current(), canReturn, fits(bounds.size) else { return false }
        hideText(true)
        row.isHidden = false
        window?.layoutIfNeeded()
        guard current(returning: true) else { stop(); return false }
        let restored = !row.isHidden && mounted(origin, button)
        guard current(returning: true), authorized(origin), current(returning: true) else { stop(); return false }
        guard restored, !row.isHidden else {
            // 未确认来源实际挂载。维持当前目标及原预览，不以回调到达推断退栈。
            row.isHidden = true
            hideText(false)
            _ = current()
            return false
        }
        eraseTarget()
        guard active else { return false }
        visit = nil
        preview = nil
        display = next
        action = Action()
        apply()
        return current()
    }
}
#endif
