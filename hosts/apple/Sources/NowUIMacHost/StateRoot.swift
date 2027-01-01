#if os(macOS)
import AppKit
import CNowUI
import NowUITexts

/// 仅限受信启动观察。正式采用还需同一启动的安装、许可和持久记录。
@MainActor
final class FirstFrame {
    struct Stamp: Equatable, Sendable {
        let installation: TextInstallation
        let window, windowGeneration, display, mount, environment, revision: UInt64
    }
    enum Step: Sendable { case mounted, drawn, afterFrame }

    struct Observation: ~Copyable, Sendable {
        let probe: LaunchProbe
        var binding: LaunchBinding { probe.binding }
        let stamp: Stamp
        let step: Step
        let previous: Data
        let revision: UInt64

        fileprivate init(_ probe: LaunchProbe, _ stamp: Stamp, _ step: Step,
                         _ previous: Data, _ revision: UInt64) {
            self.probe = probe
            self.stamp = stamp
            self.step = step
            self.previous = previous
            self.revision = revision
        }
    }

    private weak var root: StateRoot?
    private let probe: LaunchProbe
    private let stamp: Stamp
    private var validate: (@MainActor (Bool) -> Bool)?
    private var checking = false
    private var painting = false
    private var drewLabel = false
    private var drewButton = false
    private var next: Step? = .mounted

    init(_ root: StateRoot, _ probe: LaunchProbe, _ stamp: Stamp, validate: @escaping @MainActor (Bool) -> Bool) {
        self.root = root
        self.probe = probe
        self.stamp = stamp
        self.validate = validate
    }

    func cancel() {
        next = nil
        validate = nil
        probe.cancel()
    }

    private func current(buttonEnabled: Bool = false) -> Bool {
        guard !checking, let validate else { cancel(); return false }
        checking = true
        defer { checking = false }
        guard let root, root.watch === self, let window = root.window,
              window.contentView === root, window.isVisible, !window.isMiniaturized,
              validate(buttonEnabled), self.validate != nil, window.isVisible, !window.isMiniaturized else {
            cancel()
            return false
        }
        return true
    }

    /// 观察前固定受信上一份记录。异步持久化不得把旧信号贴到更新后的修订上。
    func take(_ step: Step, previous: Data, revision: UInt64) -> Observation? {
        guard !painting, !checking else { cancel(); return nil }
        guard step == next, revision != 0, !previous.isEmpty, previous.count <= NOWUI_MAX_BYTES,
              probe.binding.matches(stamp), current(), let root else { return nil }
        next = nil
        switch step {
        case .mounted:
            next = .drawn
        case .drawn:
            // 同一次同步请求内核齐两控件。窗口绘制可能跳过未失效的子视图。
            painting = true
            root.window?.display()
            if validate != nil && !drewLabel { root.label.display() }
            if validate != nil && !drewButton { root.button.display() }
            painting = false
            guard drewLabel, drewButton, current() else { cancel(); return nil }
            RunLoop.main.perform { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.current() else { return }
                    self.next = .afterFrame
                }
            }
        case .afterFrame:
            break // 已取完三步。保留原挂载检查，等待后台写入确认。
        }
        return Observation(probe, stamp, step, previous, revision)
    }

    func enableButton(_ proof: borrowing LaunchProbe.Confirmation) -> Bool {
        guard proof.belongs(to: probe, stamp: stamp), next == nil, !painting, current() else { return false }
        // 成功和失败都在本次核对结束时归还启动独占，不能等外部释放观察者。
        defer { cancel() }
        // 授权与控件更新都可能同步撤下原根。复核完之前，点击入口仍被观察票阻断。
        guard proof.authorized(), current(), let root else { return false }
        root.button.isEnabled = true
        guard current(buttonEnabled: true) else {
            root.button.isEnabled = false
            return false
        }
        return true
    }

    fileprivate func drawn(_ view: NSView, _ dirty: NSRect) {
        guard painting, validate != nil, NSGraphicsContext.current?.isDrawingToScreen == true,
              !view.bounds.isEmpty, dirty.contains(view.bounds), !view.isHiddenOrHasHiddenAncestor,
              let root, view.superview === root, root.watch === self,
              let window = view.window, window.isVisible, window.contentView === root else { return }
        if view === root.label { drewLabel = true }
        if view === root.button { drewButton = true }
    }
}

/// 控件可能被 AppKit 单独保留，最后一个控件释放后才归还窗口通道。
private final class Caption: NSTextField {
    var lifetime: ControlLifetime?
    override func draw(_ dirtyRect: NSRect) {
        let watch = (superview as? StateRoot)?.watch
        super.draw(dirtyRect)
        watch?.drawn(self, dirtyRect)
    }
}
private final class Action: NSButton {
    var lifetime: ControlLifetime?
    override func draw(_ dirtyRect: NSRect) {
        let watch = (superview as? StateRoot)?.watch
        super.draw(dirtyRect)
        watch?.drawn(self, dirtyRect)
    }
}

final class StateRoot: NSView {
    weak var watch: FirstFrame?

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow !== window { watch?.cancel() }
        super.viewWillMove(toWindow: newWindow)
    }

    override func willRemoveSubview(_ subview: NSView) {
        if subview === label || subview === button { watch?.cancel() }
        super.willRemoveSubview(subview)
    }

    let label: NSTextField
    let button: NSButton
    let installedSize: NSSize
    override var isFlipped: Bool { true }

    init(size: NSSize, lifetime: ControlLifetime) {
        let text = Caption(wrappingLabelWithString: "")
        let action = Action(title: "", target: nil, action: nil)
        text.lifetime = lifetime
        action.lifetime = lifetime
        action.isEnabled = false
        text.maximumNumberOfLines = 0
        installedSize = size
        label = text
        button = action
        super.init(frame: NSRect(origin: .zero, size: size))
        addSubview(label)
        addSubview(button)
    }

    required init?(coder: NSCoder) { nil }

    func suspend() {
        watch?.cancel()
        button.target = nil
        button.action = nil
        button.isEnabled = false
        isHidden = true
    }

    private func value(_ slice: NowuiLabel, _ data: [UInt8]) throws -> String {
        let start = Int(slice.offset), end = start + Int(slice.length)
        guard end <= data.count, let text = String(bytes: data[start..<end], encoding: .utf8)
        else { throw TextFailure.invalid }
        return text
    }

    func measure(_ f: inout NowuiStateFrame, data: [UInt8], gap: CGFloat) throws {
        let width = bounds.width
        let text = NSTextField(wrappingLabelWithString: try value(f.text, data))
        text.maximumNumberOfLines = 0
        let action = NSButton(title: try value(f.title, data), target: nil, action: nil)
        guard let cell = text.cell else { throw TextFailure.invalid }
        let height = ceil(cell.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: .greatestFiniteMagnitude)).height)
        let fit = action.fittingSize
        guard fit.width <= width, width > 0, fit.height > 0 else { throw TextFailure.unavailable }
        text.frame.size = NSSize(width: width, height: height)
        action.frame.size = NSSize(width: width, height: fit.height)
        f.width = width
        f.height = bounds.height
        f.gap = gap
        f.measured_text = NowuiMeasured(environment: f.environment, width: width, height: height,
            first: text.firstBaselineOffsetFromTop, last: height - text.lastBaselineOffsetFromBottom)
        f.measured_button = NowuiMeasured(environment: f.environment, width: fit.width, height: fit.height,
            first: action.firstBaselineOffsetFromTop, last: fit.height - action.lastBaselineOffsetFromBottom)
    }

    func apply(_ f: NowuiStateFrame, data: [UInt8]) throws {
        if f.text_changes != 0 {
            label.identifier = .init(String(f.read))
            label.stringValue = try value(f.text, data)
            label.frame = NSRect(x: 0, y: 0, width: f.width, height: f.measured_text.height)
        }
        if f.button_changes != 0 {
            button.identifier = .init(String(f.button))
            button.title = try value(f.title, data)
            button.frame = NSRect(x: 0, y: f.button_y, width: f.width, height: f.measured_button.height)
        }
    }

    func confirm(_ f: NowuiStateFrame, data: [UInt8]) throws {
        let text = try value(f.text, data), title = try value(f.title, data)
        let measure = NSRect(x: 0, y: 0, width: f.width, height: .greatestFiniteMagnitude)
        guard let cell = label.cell, ceil(cell.cellSize(forBounds: measure).height) == f.measured_text.height,
              label.firstBaselineOffsetFromTop == f.measured_text.first,
              label.frame.height - label.lastBaselineOffsetFromBottom == f.measured_text.last,
              button.fittingSize == NSSize(width: f.measured_button.width, height: f.measured_button.height),
              button.firstBaselineOffsetFromTop == f.measured_button.first,
              button.frame.height - button.lastBaselineOffsetFromBottom == f.measured_button.last,
              label.superview === self, button.superview === self,
              label.identifier?.rawValue == String(f.read), button.identifier?.rawValue == String(f.button),
              label.stringValue.utf8.elementsEqual(text.utf8), button.title.utf8.elementsEqual(title.utf8),
              label.frame == NSRect(x: 0, y: 0, width: f.width, height: f.measured_text.height),
              button.frame == NSRect(x: 0, y: f.button_y, width: f.width, height: f.measured_button.height),
              !isHidden, !label.isHidden, !button.isHidden else { throw TextFailure.invalid }
    }
}
#endif
