#if os(macOS)
import AppKit
import CNowUI
import CryptoKit
import Testing
@testable import NowUIMacHost

@Test
func instantRetainsOriginalBytes() throws {
    var bytes = Array("2024-02-29T23:59:59.000001Z".utf8)
    let first = try #require(UTCInstant(utf8: bytes))
    bytes[25] += 1
    let second = try #require(UTCInstant(utf8: bytes))
    #expect(first < second)
    #expect(String(decoding: first.utf8, as: UTF8.self) == "2024-02-29T23:59:59.000001Z")
    #expect(UTCInstant(utf8: Array("2024-02-29T23:59:59.000Z".utf8)) == nil)
}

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
                _ = try host.mountSwitch(manifest: [], page: [], display: 1) { _ in
                    Issue.record("未获准的开关不应派发动作")
                }
            }
            #expect(throws: TextFailure.self) {
                _ = try host.mountChoice(manifest: [], page: [], display: 1) { _ in
                    Issue.record("未获准的选择组不应派发动作")
                }
            }
            #expect(throws: TextFailure.self) {
                _ = try host.mountImage(manifest: [], page: [], current: { nil }, reserve: { _ in
                    Issue.record("未核准图片不得预留解码空间")
                    return nil
                })
            }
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
        let firstA = try a.channel.post(source: 1, mount: 1, micros: t, bytes: [0])
        let secondA = try a.channel.post(source: 1, mount: 1, micros: t+1, bytes: [1])
        // 只占 2 字节，直接投递由槽位上限拒绝。已取走但未回收的原件仍占槽。
        @MainActor func postThird() throws -> UInt64 {
            try a.channel.post(source: 1, mount: 1, micros: t+2, bytes: [2])
        }
        @MainActor func expectFull() throws {
            do {
                _ = try postThird()
                Issue.record("队列已满仍接受新消息")
            } catch let error as Channel.Failure {
                #expect(error.status == NOWUI_LIMIT)
            }
        }
        try expectFull()
        try a.channel.reclaim()
        #expect(a.channel.returned.isEmpty)
        let taken = try a.channel.take()
        #expect(taken.sequence == firstA && taken.bytes == [0])
        try expectFull()
        try a.channel.reclaim()
        #expect(a.channel.returned.map(\.sequence) == [firstA])
        #expect(a.channel.returned.map(\.end) == [UInt32(NOWUI_USED)])
        let thirdA = try postThird()
        #expect(thirdA == secondA + 1)
        let next = try a.channel.take()
        #expect(next.sequence == secondA && next.bytes == [1])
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
        #expect(a.channel.returned.map(\.sequence) == [secondA, thirdA])
        #expect(a.channel.returned.map(\.end) == [UInt32(NOWUI_USED), UInt32(NOWUI_ON_CLOSE)])
        try a.channel.reclaim()
        #expect(a.channel.returned.isEmpty)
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

@Test @MainActor
func revokingWindowAccessInvalidatesOnlyTheOriginalBindings() throws {
    let app = NSApplication.shared
    try #require(app.activationPolicy() == .prohibited && !app.isActive && app.keyWindow == nil)
    let frame = NSRect(x: -18000, y: -18000, width: 240, height: 90)
    let a = try WindowHost(windowID: 51, generation: 4, frame: frame, slots: 1, bytes: 8)
    let b = try WindowHost(windowID: 52, generation: 4, frame: frame, slots: 1, bytes: 8)
    defer { a.requestClose(); b.requestClose() }
    let left = try #require(a.access)
    let right = try #require(b.access)
    let editor = try #require(a.editor)
    let item = try #require(a.menu.items.first)
    let peer = try #require(b.menu.items.first)
    let window = try #require(a.controller.window)
    try #require(window.firstResponder === editor && !window.isVisible)

    WindowHost.revoke([left, left])
    #expect(a.access == nil && !a.closed && !a.focus())
    #expect(window.contentView == nil && window.firstResponder !== editor && editor.window == nil)
    #expect(a.menu.numberOfItems == 0 && item.menu == nil && item.action == nil && !item.isEnabled)
    #expect(b.access === right && peer.menu === b.menu && b.controller.window?.firstResponder === b.editor)

    let renewed = try a.renewAccess()
    WindowHost.revoke([left])
    #expect(a.access === renewed && renewed !== left && a.editor == nil && !a.focus())
    #expect(throws: TextFailure.self) { _ = try a.renewAccess() }
    WindowHost.revoke([left, renewed, right])
    #expect(a.access == nil && b.access == nil && !b.focus() && peer.menu == nil)
    #expect(!app.isActive && app.keyWindow == nil)
}

@Test @MainActor
func focusPreservesResponderChangesDuringApproval() throws {
    let app = NSApplication.shared
    try #require(app.activationPolicy() == .prohibited && !app.isActive && app.keyWindow == nil)
    // 普通输入和回显的单页产物，走实际安装与挂载入口。
    let page = Array(try #require(Data(base64Encoded:
        "AQACAAAADADovpPlhaXmlofmnKwBAQAAAAICAAAAAQAOAwAAAA8EAAAAAAAeBQAAABAGAAAAHAcAAAABABEIAAAAHwkAAAASCgAAACALAAAAEAwAAAA=")))
    let id = String(repeating: "a", count: 64)
    let manifest = Array(#"""
    {"version":1,"target":"macOS","buildId":"\#(id)","sdkAbi":"\#(id)","theme":"\#(id)","entry":1,\#
    "required":{"content":true,"text":true,"button":false,"disabled":false,"loading":false,\#
    "navigate":false,"parameter":false,"state":true,"input":true},\#
    "pages":[{"route":"/","bytes":86,"sha256":"f27febfb2e72a07ad6e25b63c88bda7ef7fd757aa94a6fad6d9bf540ec7a644e",\#
    "references":[1,2,3,4,5,6,7,8,9,10,11,12]}]}
    """#.utf8)
    @MainActor final class Installation {
        var approved: TextInstallation?
        var duringCheck: (@MainActor () -> Void)?
        func read() -> TextInstallation? {
            let action = duringCheck
            duringCheck = nil
            action?()
            return approved
        }
    }
    let installation = Installation()
    installation.approved = TextInstallation(generation: 1, manifestSHA256: Array(SHA256.hash(data: manifest)),
                                              buildID: id, sdkABI: id, theme: id)
    let frame = NSRect(x: -18000, y: -18000, width: 360, height: 200)
    let host = try WindowHost(windowID: 71, generation: 1, frame: frame, slots: 1, bytes: 1,
                              installation: installation.read)
    defer { host.requestClose() }
    let window = try #require(host.controller.window)
    try #require(!window.isVisible && !window.isKeyWindow)
    let stop = try host.mountInput(manifest: manifest, page: page)
    let first = try #require(window.contentView as? InputRoot)
    try #require(host.focus() && window.firstResponder === first.editor)
    installation.duringCheck = {
        #expect(window.makeFirstResponder(nil) && window.firstResponder === window)
    }
    #expect(!host.focus())
    #expect(window.firstResponder === window && first.active)
    try #require(host.focus() && window.firstResponder === first.editor)

    try #require(window.makeFirstResponder(nil))
    installation.duringCheck = {
        do { _ = try host.mountInput(manifest: manifest, page: page) }
        catch { Issue.record(error) }
    }
    #expect(!host.focus())
    let second = try #require(window.contentView as? InputRoot)
    stop()
    try #require(first !== second && !first.active && second.active && window.firstResponder === window)
    installation.approved = nil
    #expect(!host.focus() && !second.active && window.firstResponder === window)
    #expect(!app.isActive && app.keyWindow == nil && !window.isVisible)
}

@Test @MainActor
func closeSheetBlocksOnlyItsEditor() async throws {
    let app = NSApplication.shared
    try #require(app.activationPolicy() == .prohibited && !app.isActive && app.keyWindow == nil)
    let frame = NSRect(x: -12000, y: -12000, width: 320, height: 200)
    let a = try WindowHost(windowID: 3, generation: 1, frame: frame, slots: 1, bytes: 1)
    let b = try WindowHost(windowID: 4, generation: 1, frame: frame, slots: 1, bytes: 1)
    defer { a.controller.window?.close(); b.controller.window?.close() }
    for host in [a, b] {
        let window = try #require(host.controller.window)
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        try #require(!window.isVisible && host.focus())
    }
    let window = try #require(a.controller.window)
    let editor = try #require(a.editor)
    editor.insertText("a", replacementRange: NSRange(location: 0, length: 0))
    a.requestClose()
    let request = try #require(a.decision)
    let panel = request.alert.window
    panel.alphaValue = 0
    panel.ignoresMouseEvents = true
    a.present(request)
    try #require(panel.sheetParent === window && !window.isVisible && panel.alphaValue == 0)
    let caret = editor.selectedRange()
    try #require(caret.length == 0)
    a.menu.performActionForItem(at: 0)
    #expect(editor.selectedRange() == caret)
    try #require(window.makeFirstResponder(nil))
    #expect(!a.focus() && window.firstResponder !== editor)
    try #require(b.focus())
    b.editor?.insertText("b", replacementRange: NSRange(location: 0, length: 0))
    b.menu.performActionForItem(at: 0)
    #expect(b.editor?.selectedRange().length == 1 && b.dirty)

    request.alert.buttons[0].performClick(nil)
    let deadline = ContinuousClock.now + .seconds(3)
    while (a.decision != nil || panel.sheetParent != nil) && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(10))
    }
    try #require(a.decision == nil && panel.sheetParent == nil && a.dirty && a.focus())
    a.menu.performActionForItem(at: 0)
    #expect(editor.selectedRange().length == 1)
    a.requestClose()
    #expect(!a.resolve(request, discard: true) && !a.closed && a.dirty && editor.string == "a")
    #expect(!app.isActive && app.keyWindow == nil && !window.isVisible && !panel.isVisible)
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
        guard let bitmap = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8,
            bytesPerRow: side * 4, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
        else { throw TextFailure.unavailable }
        return bitmap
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
        guard let target = WindowHost.ImageTarget(host, view: view, rect: rect, use: use, environment: 1)
        else { throw TextFailure.invalid }
        return target
    }
    let plain = try target(.image)
    let fixed = try target(.icon(directional: false))
    let arrow = try target(.icon(directional: true))
    func onBlack(_ rgb: UInt32) -> ImageInstallation.MonochromeBoundary? {
        .init(appearance: view.effectiveAppearance.name, direction: .rightToLeft,
              surfaceRGB: 0, boundaryRGB: rgb)
    }
    #expect(onBlack(0x222222) == nil)
    #expect(onBlack(0x1000000) == nil)
    let green = try #require(onBlack(0x00ff00))
    let tinted = try target(.monochromeIcon(directional: false, colors: green))
    typealias Reader = WindowHost.ImageReader
    var current: Reader.Current?
    var probe: ((Int) -> Void)?
    var checks = 0
    var issued = 0
    var returned: [Int] = []
    func borrow(_ bitmap: CGImage, _ item: WindowHost.ImageTarget, member: String = "image",
                purpose: Reader.Purpose = .image, slot: Reader.Slot = .source) -> Reader {
        issued += 1
        let id = issued
        let reader = Reader(image: bitmap, target: item, member: member, slot: slot,
                            purpose: purpose, permission: 3, current: {
            checks += 1
            probe?(checks)
            return current
        }, release: { returned.append(id) })
        current = .init(reader: reader, permission: 3, environment: 1)
        return reader
    }

    // 同窗同一位置的两个使用者独立登记，即使位图和许可代次相同。
    @MainActor final class Loan {
        var current: Reader.Current?
        var checks = 0
        var returns = 0

        func revoke() {
            let reader = current?.reader
            current = nil
            reader?.cancel()
        }
    }
    func share(_ loan: Loan, revokeAt: Int? = nil) -> Reader {
        let reader = Reader(image: image, target: plain, member: "image", slot: .source,
                            purpose: .image, permission: 3, current: {
            let original = loan.current
            loan.checks += 1
            if loan.checks == revokeAt {
                loan.revoke()
                #expect(loan.returns == 0)
            }
            return original
        }, release: { loan.returns += 1 })
        loan.current = .init(reader: reader, permission: 3, environment: 1)
        return reader
    }

    var completed = false
    view.paint = {
        guard NSGraphicsContext.current?.cgContext === buffer else { return }
        let expected = try #require(image.dataProvider?.data) as Data
        for point in 0...2 {
            buffer.clear(rect)
            let a = Loan(), b = Loan()
            let first = share(a, revokeAt: point)
            let second = share(b)
            if point == 0 {
                a.revoke()
                #expect(a.returns == 1)
            }
            #expect(throws: TextFailure.self) { try host.drawBorrowed(first, scratchBytes: bytes) }
            #expect(a.checks == point && a.returns == 1 && b.checks == 0 && b.returns == 0)
            first.cancel()
            let untouched = try #require(buffer.makeImage()?.dataProvider?.data) as Data
            #expect(untouched == Data(count: bytes))
            try host.drawBorrowed(second, scratchBytes: bytes)
            let drawn = try #require(buffer.makeImage()?.dataProvider?.data) as Data
            #expect(drawn == expected && b.checks == 2 && b.returns == 1)
            second.cancel()
            #expect(a.returns == 1 && b.returns == 1)
        }
        buffer.clear(rect)
        for (item, mirror) in [(plain, false), (fixed, false), (arrow, true)] {
            checks = 0
            let reader = borrow(image, item)
            try host.drawBorrowed(reader, scratchBytes: bytes)
            #expect(throws: TextFailure.self) { try host.drawBorrowed(reader, scratchBytes: bytes) }
            try #require(checks == 2)
            let color = try left()
            #expect(color == (mirror ? [0, 0, 255, 255] : [255, 0, 0, 255]))
        }
        for invalid in [borrow(mono, tinted), borrow(mono, plain, purpose: .monochromeIcon),
                        borrow(mono, tinted, purpose: .monochromeIcon, slot: .fallback)] {
            #expect(throws: TextFailure.self) { try host.drawBorrowed(invalid, scratchBytes: bytes) }
        }
        try host.drawBorrowed(borrow(mono, tinted, purpose: .monochromeIcon), scratchBytes: bytes)
        #expect(try left() == [0, 255, 0, 255])
        buffer.clear(rect)
        #expect(throws: TextFailure.self) {
            try host.drawBorrowed(borrow(image, plain), scratchBytes: bytes - 1)
        }
        #expect(throws: TextFailure.self) {
            try host.drawBorrowed(borrow(image, plain, member: " \t\n\u{3000}"), scratchBytes: bytes)
        }
        let stale = borrow(image, plain)
        let live = borrow(mono, plain)
        #expect(throws: TextFailure.self) { try host.drawBorrowed(stale, scratchBytes: bytes) }
        live.cancel()
        live.cancel()
        #expect(throws: TextFailure.self) { try host.drawBorrowed(live, scratchBytes: bytes) }
        enum Change: CaseIterable { case revoked, permission, environment, cancelled, direction }
        for change in Change.allCases {
            checks = 0
            let reader = borrow(image, arrow)
            probe = { [weak reader] count in
                guard count == 2 else { return }
                switch change {
                case .revoked: current = nil
                case .permission: current = .init(reader: reader, permission: 4, environment: 1)
                case .environment: current = .init(reader: reader, permission: 3, environment: 2)
                case .cancelled:
                    reader?.cancel()
                    #expect(!returned.contains(issued))
                case .direction: view.userInterfaceLayoutDirection = .leftToRight
                }
            }
            #expect(throws: TextFailure.self) { try host.drawBorrowed(reader, scratchBytes: bytes) }
            probe = nil
            try #require(checks == 2)
            #expect(try left() == [0, 0, 0, 0])
        }
        completed = true
    }
    defer { view.paint = nil }
    view.displayIgnoringOpacity(view.bounds, in: NSGraphicsContext(cgContext: buffer, flipped: false))
    #expect(completed && !window.isVisible && !app.isActive && app.keyWindow == nil)
    // 登记仍在时丢弃未移交的读者，不能由复核闭包反向保活。
    _ = borrow(image, plain)
    #expect(current?.reader == nil)
    #expect(returned == Array(1...issued))
    let pending = borrow(image, plain)
    host.requestClose()
    #expect(host.closed && returned == Array(1...issued))
    pending.cancel()
    #expect(throws: TextFailure.self) { try host.drawBorrowed(pending, scratchBytes: bytes) }
    #expect(returned == Array(1...issued))
}
#endif
