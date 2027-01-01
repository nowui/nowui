import Foundation
import Testing
@testable import NowUIiOSHost

@MainActor
private final class Source {
    let origin: PhotoOrigin
    var current: PhotoOrigin?
    var duringCheck: (() -> Void)?
    weak var original: NSItemProvider?

    init() throws {
        origin = try #require(PhotoOrigin(installation: 1, display: 1, instance: 1, mount: 1, action: 1))
        current = origin
    }

    func select() throws -> (PhotoTicket, PhotoReference) {
        let gate = Selection<NSItemProvider>()
        var result: PhotoReference?
        let request = gate.beginPhoto(origin, check: { [weak self] in
            self?.duringCheck?()
            return self?.current
        }) { _, reference in result = reference }
        let ticket = try #require(request)
        let value = NSItemProvider()
        original = value
        gate.settle(ticket, value) { current }
        return (ticket, try #require(result))
    }
}

@Test @MainActor
func revokeBeforeLastReturn() throws {
    let source = try Source()
    let (ticket, ref) = try source.select()
    #expect(Mirror(reflecting: ref).children.isEmpty)
    let a = try #require(ref.borrow(ticket))
    let b = try #require(ref.borrow(ticket))
    a.release()
    a.release()
    #expect(!a.current() && b.current())
    ref.revoke()
    #expect(!b.current() && ref.borrow(ticket) == nil)
    #expect(source.original != nil)
    ref.release()
    ref.release()
    #expect(source.original != nil)
    b.release()
    #expect(source.original == nil)
}

@Test @MainActor
func sameOriginNeedsOriginalTicket() throws {
    let source = try Source()
    let (ticket, ref) = try source.select()
    let (other, _) = try source.select()
    #expect(ref.borrow(other) == nil)
    let reader = try #require(ref.borrow(ticket))
    source.current = PhotoOrigin(installation: 1, display: 1, instance: 1, mount: 2, action: 1)
    #expect(!reader.current())
    source.current = source.origin
    #expect(!ref.current(ticket))
    reader.release()
    ref.release()
}

@Test @MainActor
func returnOrRevokeDuringCheck() throws {
    let source = try Source()
    let (ticket, ref) = try source.select()
    let reader = try #require(ref.borrow(ticket))
    source.duringCheck = {
        #expect(ref.borrow(ticket) == nil)
        reader.release()
    }
    #expect(!reader.current())
    source.duringCheck = { ref.revoke() }
    #expect(ref.borrow(ticket) == nil)
    source.duringCheck = nil
    #expect(!ref.current(ticket))
    ref.release()
}
