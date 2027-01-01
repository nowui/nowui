#if os(macOS)
import AppKit

/// 每份挂载独占一次预留。停用后，已开始的同步绘制退出才可归还。
@MainActor
private final class Frame {
    let image: CGImage
    let slot: WindowHost.ImageReader.Slot
    private let release: @MainActor () -> Void

    init(_ image: CGImage, _ slot: WindowHost.ImageReader.Slot, _ release: @escaping @MainActor () -> Void) {
        self.image = image
        self.slot = slot
        self.release = release
    }

    isolated deinit { release() }
}

extension ImageInstallation {
    /// 仅在 check 通过并获得整份额度后调用。宿主须另行限制格式及解码器内部成本。
    /// 只有绘制明确返回 false 才可尝试已核准的备选，不能用它跳过原件或额度检查。
    @MainActor private func raster(_ member: Member) throws -> CGImage? {
        guard let input = NSImage(data: Data(member.svg)) else { throw TextFailure.invalid }
        input.cacheMode = .never
        let size = NSSize(width: member.width, height: member.height)
        guard input.size == size, input.representations.count == 1,
              let space = CGColorSpace(name: CGColorSpace.sRGB),
              let buffer = CGContext(data: nil, width: pixelWidth, height: pixelHeight,
                  bitsPerComponent: 8, bytesPerRow: rowBytes, space: space,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              buffer.bytesPerRow == rowBytes else { throw TextFailure.unavailable }
        let area = NSRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight)
        buffer.clear(area)
        let scale = min(area.width / size.width, area.height / size.height)
        let width = size.width * scale
        let height = size.height * scale
        let box = NSRect(x: (area.width - width) / 2, y: (area.height - height) / 2,
                         width: width, height: height)
        let context = NSGraphicsContext(cgContext: buffer, flipped: false)
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = context
        guard let rep = input.bestRepresentation(for: box, context: context, hints: nil),
              rep.size == size else { throw TextFailure.invalid }
        guard rep.draw(in: box, from: .zero, operation: .copy, fraction: 1,
                       respectFlipped: false, hints: nil) else { return nil }
        guard let result = buffer.makeImage(), result.bytesPerRow == rowBytes,
              result.width == pixelWidth, result.height == pixelHeight,
              result.bitsPerPixel == 32, result.bitsPerComponent == 8,
              !result.isMask, result.colorSpace?.model == .rgb else { throw TextFailure.invalid }
        return result
    }

    @MainActor fileprivate func load(current: () -> Bool, release: @escaping @MainActor () -> Void) throws -> Frame {
        do {
            guard current() else { throw TextFailure.unavailable }
            if let image = try autoreleasepool(invoking: { try raster(source) }) {
                return Frame(image, .source, release)
            }
            guard let fallback, current(),
                  let image = try autoreleasepool(invoking: { try raster(fallback) })
            else { throw TextFailure.unavailable }
            return Frame(image, .fallback, release)
        } catch {
            release()
            throw error
        }
    }
}

final class ImageRoot: NSView {
    private let picture: Picture
    private let lifetime: ControlLifetime

    init(host: WindowHost, approval: ImageInstallation, lifetime: ControlLifetime,
         current: @escaping @MainActor () -> Bool, release: @escaping @MainActor () -> Void) throws {
        self.lifetime = lifetime
        picture = try Picture(host: host, approval: approval, current: current, release: release)
        super.init(frame: picture.frame)
        if approval.monochrome != nil { userInterfaceLayoutDirection = host.layoutDirection }
        addSubview(picture)
    }

    required init?(coder: NSCoder) { nil }
    override var isFlipped: Bool { true }

    var ready: Bool { picture.ready }

    override var userInterfaceLayoutDirection: NSUserInterfaceLayoutDirection {
        didSet {
            if let colors = picture.monochrome, colors.direction != userInterfaceLayoutDirection { stop() }
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        if window != nil, let colors = picture.monochrome, colors.appearance != effectiveAppearance.name { stop() }
    }

    func directionChanged() {
        if picture.monochrome != nil { stop() }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let colors = picture.monochrome else { return }
        guard ready else { stop(); return }
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        context.saveGState()
        context.setFillColor(colors.surface)
        context.fill(dirtyRect)
        context.restoreGState()
    }

    func stop() {
        picture.stop()
        isHidden = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stop() }
    }
}

private final class Picture: NSView {
    private weak var host: WindowHost?
    private var current: (@MainActor () -> Bool)?
    private var bitmap: Frame?
    private var approval: ImageInstallation?
    private var checking = false
    private var appearanceObservation: NSKeyValueObservation?
    private var displayObserver: NSObjectProtocol?

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let window, window === host?.controller.window else { stop(); return }
        guard let colors = monochrome, appearanceObservation == nil else { return }
        // 根视图可以固定自己的外观，仍须独立核对原窗，不能等下一次 draw。
        let center = NSWorkspace.shared.notificationCenter
        displayObserver = center.addObserver(forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
            object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                if !colors.currentContrast { self?.stop() }
            }
        }
        appearanceObservation = window.observe(\.effectiveAppearance, options: [.new]) { [weak self] _, change in
            if change.newValue?.name != colors.appearance {
                MainActor.assumeIsolated { self?.stop() }
            }
        }
    }

    private func stopObserving() {
        appearanceObservation?.invalidate()
        appearanceObservation = nil
        if let displayObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(displayObserver)
            self.displayObserver = nil
        }
    }

    isolated deinit { stopObserving() }

    init(host: WindowHost, approval: ImageInstallation, current: @escaping @MainActor () -> Bool,
         release: @escaping @MainActor () -> Void) throws {
        self.host = host
        self.approval = approval
        self.current = current
        bitmap = try approval.load(current: current, release: release)
        super.init(frame: NSRect(x: 0, y: 0, width: approval.width, height: approval.height))
        if approval.monochrome != nil { userInterfaceLayoutDirection = host.layoutDirection }
        setAccessibilityElement(approval.label != nil)
        if let label = approval.label {
            setAccessibilityRole(.image)
            setAccessibilityLabel(label)
        }
    }

    required init?(coder: NSCoder) { nil }

    override var userInterfaceLayoutDirection: NSUserInterfaceLayoutDirection {
        didSet {
            if let colors = monochrome, colors.direction != userInterfaceLayoutDirection { stop() }
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        if window != nil, let colors = monochrome, colors.appearance != effectiveAppearance.name { stop() }
    }

    var monochrome: ImageInstallation.MonochromeBoundary? { approval?.monochrome }

    var ready: Bool {
        guard !checking else { return false }
        checking = true
        defer { checking = false }
        guard current?() == true, let approval, bitmap != nil,
              let host, !host.closed, let window, host.controller.window === window,
              let root = superview, window.contentView === root else { return false }
        if let colors = approval.monochrome {
            guard window.effectiveAppearance.name == colors.appearance,
                  root.effectiveAppearance.name == colors.appearance,
                  effectiveAppearance.name == colors.appearance,
                  userInterfaceLayoutDirection == colors.direction,
                  root.userInterfaceLayoutDirection == colors.direction else { return false }
        }
        let pixels = convertToBacking(bounds)
        return pixels == pixels.integral && pixels.size == NSSize(width: approval.pixelWidth, height: approval.pixelHeight)
    }

    func stop() {
        guard let approval else { return }
        stopObserving()
        current = nil
        self.approval = nil
        if approval.monochrome != nil { (superview as? ImageRoot)?.isHidden = true }
        isHidden = true
        setAccessibilityElement(false)
        setAccessibilityLabel(nil)
        bitmap = nil
    }

    override func draw(_ dirtyRect: NSRect) {
        guard dirtyRect.intersects(bounds) else { return }
        guard ready, let approval, let bitmap, let host else { stop(); return }
        let member = bitmap.slot == .source ? approval.source : approval.fallback
        guard let member else { stop(); return }
        let use: WindowHost.ImageUse = approval.monochrome.map {
            .monochromeIcon(directional: member.directional, colors: $0)
        } ?? .image
        guard let target = WindowHost.ImageTarget(host, view: self, rect: bounds,
                                                  use: use, environment: approval.environment)
        else { stop(); return }
        weak var active: WindowHost.ImageReader?
        let reader = WindowHost.ImageReader(image: bitmap.image, target: target, member: member.name,
            slot: bitmap.slot, purpose: approval.monochrome == nil ? .image : .monochromeIcon,
            permission: approval.permission, current: { [weak self] in
                guard let self, self.ready, self.bitmap === bitmap else { return nil }
                return .init(reader: active, permission: approval.permission, environment: approval.environment)
            }, release: { withExtendedLifetime(bitmap) {} })
        active = reader
        do {
            try host.drawBorrowed(reader, scratchBytes: approval.budget.scratchBytes)
        } catch {
            stop()
        }
    }
}
#endif
