#if os(macOS)
import AppKit
import CNowUI
import Testing
@testable import NowUIMacHost

@Test @MainActor
func hiddenWindows() async throws {
    let app = NSApplication.shared
    try #require(app.activationPolicy() == .prohibited && !app.isActive && app.keyWindow == nil)
    let frame = NSRect(x: 0, y: 0, width: 240, height: 80)
    let a = try WindowHost(windowID: 1, generation: 1, frame: frame, slots: 2, bytes: 16)
    let b = try WindowHost(windowID: 2, generation: 1, frame: frame, slots: 2, bytes: 16)
    try autoreleasepool {
        for host in [a, b] {
            let window = try #require(host.controller.window)
            let editor = try #require(host.editor)
            #expect(throws: TextFailure.self) { try host.mountTexts(manifest: [], page: []) }
            #expect(throws: TextFailure.self) {
                try host.mountState(manifest: [], page: [], display: 1, gap: 0, environment: { 1 },
                                    report: { _ in Issue.record("未挂载的页面不应派发动作") })
            }
            #expect(window.contentView === editor)
            #expect(!window.isVisible && !window.isKeyWindow && window.firstResponder === editor)
            editor.insertText("a", replacementRange: NSRange(location: 0, length: 0))
            #expect(host.dirty)
        }
        a.menu.performActionForItem(at: 0)
        #expect(a.editor?.selectedRange().length == 1)
        #expect(b.editor?.selectedRange().length == 0)
        a.requestClose()
        b.requestClose()
        let first = try #require(a.decision)
        let other = try #require(b.decision)
        a.requestClose()
        #expect(a.decision === first)
        #expect(!a.resolve(other, discard: true))
        a.editor?.insertText("b", replacementRange: NSRange(location: 0, length: 1))
        #expect(!a.resolve(first, discard: true))
        #expect(b.resolve(other, discard: false))
        #expect(!b.closed && b.dirty)
        let t: Int64 = 1 << 53
        _ = try a.channel.post(source: 1, mount: 1, micros: t, bytes: [0])
        let firstID = try b.channel.post(source: 1, mount: 1, micros: t, bytes: [1])
        let nextID = try b.channel.post(source: 1, mount: 1, micros: t+1, bytes: [2])
        #expect(throws: Channel.Failure.self) {
            _ = try b.channel.click(source: 2, mount: 1, micros: t+2)
        }
        let initial = try b.channel.take()
        #expect(initial.sequence == firstID && initial.bytes == [1])
        a.requestClose()
        let valid = try #require(a.decision)
        #expect(a.resolve(valid, discard: true))
        #expect(a.closed && !a.focus() && !a.resolve(valid, discard: true))
        #expect(a.channel.returned.map(\.end) == [UInt32(NOWUI_ON_CLOSE)])
        #expect(!b.closed && b.controller.window?.firstResponder === b.editor)
        b.editor?.insertText(".", replacementRange: NSRange(location: 1, length: 0))
        #expect(b.editor?.string == "a.")
        let latest = try b.channel.take()
        #expect(latest.sequence == nextID && latest.bytes == [2])
        #expect(latest.message.micros - initial.message.micros == 1)
        b.requestClose()
        let final = try #require(b.decision)
        #expect(b.resolve(final, discard: true))
        #expect(b.channel.returned.map(\.sequence) == [1, 2])
        #expect(b.channel.returned.allSatisfy { $0.end == UInt32(NOWUI_USED) })
    }
    let deadline = ContinuousClock.now + .seconds(3)
    while (!a.channel.destroyed || !b.channel.destroyed) && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(10))
    }
    for host in [a, b] {
        #expect(host.closed && host.channel.destroyed && host.channel.failure == nil)
        #expect(host.editor == nil)
    }
    #expect(!app.isActive && app.keyWindow == nil)
}

@Test
func installationFields() {
    let id = String(repeating: "a", count: 64)
    func record(_ generation: UInt64, _ length: Int, _ build: String) -> TextInstallation? {
        TextInstallation(generation: generation, manifestSHA256: [UInt8](repeating: 0, count: length),
                         buildID: build, sdkABI: id, theme: id)
    }
    #expect(record(1, 32, id) != nil)
    #expect(record(0, 32, id) == nil)
    #expect(record(1, 31, id) == nil)
    #expect(record(1, 32, id.uppercased()) == nil)
    #expect(record(1, 32, String(id.dropFirst())) == nil)
}

@MainActor
private final class ImageView: NSView {
    var paint: (() throws -> Void)?
    override func draw(_ dirtyRect: NSRect) {
        do { try paint?() }
        catch { Issue.record(error) }
    }
}

@Test @MainActor
func borrowedImage() throws {
    let app = NSApplication.shared
    try #require(app.activationPolicy() == .prohibited && !app.isActive && app.keyWindow == nil)
    let frame = NSRect(x: 0, y: 0, width: 160, height: 80)
    let host = try WindowHost(windowID: 1, generation: 3, frame: frame, slots: 1, bytes: 1)
    defer { host.requestClose() }
    let window = try #require(host.controller.window)
    let view = ImageView(frame: frame)
    window.contentView = view
    view.userInterfaceLayoutDirection = .rightToLeft
    let rect = NSRect(x: 0, y: 0, width: 4, height: 4)
    let scale = window.backingScaleFactor
    let side = try #require(Int(exactly: rect.width * scale))
    let bytes = side * side * 4
    let space = try #require(CGColorSpace(name: CGColorSpace.sRGB))
    func bitmap() throws -> CGContext {
        try #require(CGContext(data: nil, width: side, height: side, bitsPerComponent: 8,
            bytesPerRow: side * 4, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue))
    }
    let source = try bitmap()
    source.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
    source.fill(CGRect(x: 0, y: 0, width: side / 2, height: side))
    source.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
    source.fill(CGRect(x: side / 2, y: 0, width: side / 2, height: side))
    let image = try #require(source.makeImage())
    let mask = try bitmap()
    mask.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
    mask.fill(CGRect(x: 0, y: 0, width: side, height: side))
    let mono = try #require(mask.makeImage())
    let buffer = try bitmap()
    buffer.scaleBy(x: scale, y: scale)
    func left() throws -> [UInt8] {
        let pixels = try #require(buffer.makeImage()?.dataProvider?.data) as Data
        return Array(pixels.prefix(4))
    }
    func target(_ use: WindowHost.ImageUse) throws -> WindowHost.ImageTarget {
        try #require(WindowHost.ImageTarget(host, view: view, rect: rect, use: use, environment: 1))
    }
    let plain = try target(.image)
    let fixed = try target(.icon(directional: false))
    let arrow = try target(.icon(directional: true))
    let green = CGColor(srgbRed: 0, green: 1, blue: 0, alpha: 1)
    let tinted = try target(.monochromeIcon(directional: false, foreground: green))
    var completed = false
    view.paint = {
        guard NSGraphicsContext.current?.cgContext === buffer else { return }
        for (item, mirror) in [(plain, false), (fixed, false), (arrow, true)] {
            var calls = 0
            try host.drawBorrowed(image, at: item, scratchBytes: bytes) {
                calls += 1
                return 1
            }
            try #require(calls == 2)
            let color = try left()
            #expect(color == (mirror ? [0, 0, 255, 255] : [255, 0, 0, 255]))
        }
        try host.drawBorrowed(mono, at: tinted, scratchBytes: bytes) { 1 }
        #expect(try left() == [0, 255, 0, 255])
        buffer.clear(rect)
        #expect(throws: TextFailure.self) {
            try host.drawBorrowed(image, at: plain, scratchBytes: bytes - 1) { 1 }
        }
        var reads = 0
        #expect(throws: TextFailure.self) {
            try host.drawBorrowed(image, at: plain, scratchBytes: bytes) {
                reads += 1
                return reads == 1 ? 1 : nil
            }
        }
        try #require(reads == 2)
        #expect(try left() == [0, 0, 0, 0])
        reads = 0
        #expect(throws: TextFailure.self) {
            try host.drawBorrowed(image, at: arrow, scratchBytes: bytes) {
                reads += 1
                if reads == 2 { view.userInterfaceLayoutDirection = .leftToRight }
                return 1
            }
        }
        try #require(reads == 2)
        #expect(try left() == [0, 0, 0, 0])
        completed = true
    }
    defer { view.paint = nil }
    view.displayIgnoringOpacity(view.bounds, in: NSGraphicsContext(cgContext: buffer, flipped: false))
    #expect(completed && !window.isVisible && !app.isActive && app.keyWindow == nil)
}
#endif
