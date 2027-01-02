#if os(macOS)
import AppKit
import CNowUI

/// 只交接受信宿主已独立核准的无结果导航。没有注册系统点击或打开目标页。
final class NavigationRoot: NSView {
    /// 每次交接只认原动作。明确取消后，同一按钮的新动作也不能复用旧票。
    final class Action {
        fileprivate init() {}
    }

    let button = NSButton(title: "", target: nil, action: nil)
    let indicator = NSProgressIndicator()
    let display, mount: UInt64
    private(set) var index: NowuiNavigationIndex
    private(set) var parameter, argument: String
    private(set) var action = Action()
    private(set) var pending: UInt64?
    private let row = NSStackView()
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
        row.isHidden = hidden
    }

    override func viewWillMove(toWindow other: NSWindow?) {
        if window != nil && window !== other { stop() }
        super.viewWillMove(toWindow: other)
    }

    func stop() {
        guard active else { return }
        owner = nil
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
        let progress = index.loading != 0 || pending != nil
        button.isEnabled = index.disabled == 0 && pending == nil
        indicator.isHidden = !progress
        if progress { indicator.startAnimation(nil) } else { indicator.stopAnimation(nil) }
    }

    private func current(starting: Bool = false) -> Bool {
        guard let available = owner?(), active, let window,
              window.contentView === self, !isHidden, !lifetime.channel.stopped,
              row.superview === self, button.superview === row, indicator.superview === row, !button.isHidden,
              button.target == nil, button.action == nil, button.identifier?.rawValue == String(index.button.reference),
              button.title.utf8.elementsEqual(title.utf8),
              button.isEnabled == (index.disabled == 0 && pending == nil),
              indicator.isHidden == (index.loading == 0 && pending == nil), active
        else { stop(); return false }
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
        guard active, !busy, sender === button, original === action, pending == nil else { return nil }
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
        guard current(), authorized(index.navigation, index.destination), current(), !row.isHidden else {
            stop()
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
}
#endif
