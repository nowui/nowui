#if os(macOS)
import AppKit
import CNowUI
import NowUITexts

/// 一个展示期只持有一份已核页块。整帧应用失败时保留 Rust 上次确认值。
@MainActor
final class StatePage: NSObject {
    private let lifetime: ControlLifetime
    private let current: @MainActor () -> UInt64?
    let report: @MainActor (Error) -> Void
    private let gap: CGFloat
    private weak var window: NSWindow?
    private var handle: OpaquePointer?
    private var revoked = false
    private weak var pending: StateRoot?
    private var last: NowuiStateFrame
    private(set) var rendering = false
    private var mount: UInt64 = 0
    private(set) var firstFrame: FirstFrame?
    private(set) var root: StateRoot?
    private static let size = UInt32(MemoryLayout<NowuiStateFrame>.stride)

    init(window: NSWindow, lifetime: ControlLifetime, display: UInt64, gap: CGFloat,
         manifest: [UInt8], page: [UInt8], approval: TextInstallation,
         report: @escaping @MainActor (Error) -> Void,
         current: @escaping @MainActor () -> UInt64?) throws {
        guard let environment = current(), let m = UInt32(exactly: manifest.count),
              let p = UInt32(exactly: page.count) else { throw TextFailure.unavailable }
        self.lifetime = lifetime
        self.current = current
        self.gap = gap
        self.report = report
        self.window = window
        var frame = NowuiStateFrame()
        frame.installation = approval.record
        frame.target = lifetime.channel.target
        frame.display = display
        frame.mount = 1
        frame.environment = environment
        frame.page = 1
        last = frame
        super.init()
        try Self.check(nowui_state_open(&frame, Self.size, manifest, m, page, p, &handle))
    }

    private static func check(_ status: UInt32) throws {
        guard status == NOWUI_OK else { throw TextFailure.native(status) }
    }

    isolated deinit { close() }

    func close() {
        guard let page = handle else { return }
        firstFrame?.cancel()
        handle = nil
        pending?.suspend()
        root?.suspend()
        nowui_state_close(page)
        nowui_state_release(page)
    }

    func finishLaunch(_ proof: consuming LaunchProbe.Confirmation) throws {
        guard let watch = firstFrame, !rendering, handle != nil,
              watch.enableButton(proof), firstFrame === watch else { throw TextFailure.unavailable }
        root?.watch = nil
        firstFrame = nil
    }

    @objc private func click(_ sender: NSButton) {
        guard firstFrame == nil, !rendering, sender === root?.button, sender.isEnabled, handle != nil,
              let window, window.contentView === root, sender.window === window else { return }
        do { try render(click: true) }
        catch {
            root?.suspend()
            if handle != nil || revoked { report(error) }
        }
    }

    // 授权丢失后即使重见相同标识，也不能沿用之前的展示和已确认值。
    private func environmentID() throws -> UInt64 {
        let result = current()
        guard handle != nil else { throw TextFailure.unavailable }
        guard let result, result != 0 else {
            revoked = true
            close()
            throw TextFailure.unavailable
        }
        return result
    }

    private func checkButton(_ button: NSButton, enabled: Bool) throws {
        guard button.target === self, button.action == #selector(click(_:)),
              button.isEnabled == enabled, handle != nil else { throw TextFailure.invalid }
    }

    private func observe(_ candidate: StateRoot, _ probe: LaunchProbe,
                         _ frame: NowuiStateFrame, _ data: [UInt8]) {
        let stamp = FirstFrame.Stamp(installation: probe.binding.installation, window: frame.target.window,
            windowGeneration: frame.target.generation, display: frame.display, mount: frame.mount,
            environment: frame.environment, revision: frame.revision)
        let bytes = Array(data.prefix(Int(frame.title.offset + frame.title.length)))
        let watch = FirstFrame(candidate, probe, stamp) { [weak self, weak candidate, weak window] enabled in
            guard let self, !rendering, let candidate, let window,
                  handle != nil, (try? environmentID()) == stamp.environment,
                  root === candidate, self.window === window,
                  window.contentView === candidate, candidate.window === window,
                  candidate.bounds == NSRect(origin: .zero, size: candidate.installedSize),
                  candidate.subviews.count == 2, candidate.alphaValue > 0,
                  candidate.button.alphaValue > 0, candidate.label.alphaValue > 0,
                  last.mount == stamp.mount, last.revision == stamp.revision else { return false }
            do {
                try candidate.confirm(last, data: bytes)
                try checkButton(candidate.button, enabled: enabled)
                return true
            } catch { return false }
        }
        firstFrame = watch
        candidate.watch = watch
        candidate.needsDisplay = true
    }

    func render(click: Bool = false, observe probe: LaunchProbe? = nil) throws {
        guard !rendering, !click || firstFrame == nil, let window,
              let original = window.contentView, let page = handle else {
            throw TextFailure.unavailable
        }
        firstFrame?.cancel()
        rendering = true
        defer { rendering = false }
        let bounds = original.bounds
        var frame = last
        let environment = try environmentID()
        if click {
            guard let root, original === root, frame.environment == environment,
                  root.installedSize == bounds.size else { throw TextFailure.unavailable }
            let micros = Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000)
            (frame.message, frame.sequence) = try lifetime.channel.click(
                source: UInt64(frame.action), mount: frame.mount, micros: micros)
        } else {
            guard mount < UInt64.max else { throw TextFailure.unavailable }
            mount += 1
            frame.mount = mount
            frame.revision = 0
            frame.sequence = 0
            frame.message = NowuiMessage()
            frame.environment = environment
        }

        func verify(_ view: NSView) throws {
            guard try environmentID() == environment, window.contentView === view,
                  view.window === window, view.bounds.size == bounds.size, handle == page else { throw TextFailure.unavailable }
        }

        try verify(original)
        var data = [UInt8](repeating: 0, count: Int(NOWUI_MAX_TEXT_BYTES))
        try Self.check(nowui_state_begin(page, &frame, Self.size, click ? 1 : 0, &data, NOWUI_MAX_TEXT_BYTES))
        var committed = false
        defer {
            if !committed && handle != nil { nowui_state_finish(page, &frame, Self.size, 0) }
        }
        let candidate = click ? root : StateRoot(size: bounds.size, lifetime: lifetime)
        guard let candidate else { throw TextFailure.unavailable }
        try candidate.measure(&frame, data: data, gap: gap)
        try verify(original)
        try Self.check(nowui_state_propose(page, &frame, Self.size))
        try candidate.apply(frame, data: data)
        try verify(original)
        // 最后一次核准可能同步结束展示。先登记候选，撤销时连同旧根一起停用。
        pending = candidate
        defer { pending = nil }
        if !click {
            candidate.button.target = self
            candidate.button.action = #selector(self.click(_:))
            window.contentView = candidate
        }
        do {
            try verify(candidate)
            try candidate.confirm(frame, data: data)
            try checkButton(candidate.button, enabled: click)
            try Self.check(nowui_state_finish(page, &frame, Self.size, 1))
            committed = true
            last = frame
            if !click {
                root?.suspend()
                root = candidate
                // 探测中途重测会取消观察，不能借换根恢复动作。
                let enabled = probe == nil && firstFrame == nil
                candidate.button.isEnabled = enabled
                try verify(candidate)
                try candidate.confirm(frame, data: data)
                try checkButton(candidate.button, enabled: enabled)
                if let probe {
                    observe(candidate, probe, frame, data)
                }
            }
        } catch {
            candidate.suspend()
            if !click && window.contentView === candidate { window.contentView = original }
            throw error
        }
    }
}
#endif
