import Testing
@testable import NowUIiOSHost

private final class Reference {}

@Test @MainActor
func independentRequests() throws {
    let origin = try #require(PhotoOrigin(installation: 1, display: 1, instance: 1, mount: 1, action: 1))
    let a = Selection<Reference>()
    let b = Selection<Reference>()
    var cleanups = 0
    var accepted = 0
    let first = try #require(a.begin(origin) { result in
        #expect(result == nil)
        cleanups += 1
    })
    let second = try #require(b.begin(origin) { result in
        #expect(result != nil)
        accepted += 1
    })
    a.settle(second, Reference()) { origin }
    #expect(cleanups == 0)
    a.cancel()
    #expect(a.begin(origin) { _ in Issue.record("overlap") } == nil)
    weak var late: Reference?
    do {
        let value = Reference()
        late = value
        a.settle(first, value) { origin }
    }
    #expect(late == nil && cleanups == 1)
    let next = try #require(a.begin(origin) { result in
        #expect(result == nil)
        cleanups += 1
    })
    a.settle(first, Reference()) { origin }
    #expect(cleanups == 1)
    a.close()
    a.settle(next, Reference()) { origin }
    #expect(cleanups == 2)
    #expect(a.begin(origin) { _ in Issue.record("closed") } == nil)
    b.settle(second, Reference()) { origin }
    b.settle(second, Reference()) { origin }
    #expect(accepted == 1)
}

@Test @MainActor
func recheckBeforeHandoff() throws {
    let origin = try #require(PhotoOrigin(installation: 1, display: 2, instance: 3, mount: 4, action: 5))
    let gate = Selection<Reference>()
    var cleanups = 0
    func start() throws -> Selection<Reference>.Ticket {
        try #require(gate.begin(origin) { result in
            #expect(result == nil)
            cleanups += 1
        })
    }
    for current in [
        PhotoOrigin(installation: 2, display: 2, instance: 3, mount: 4, action: 5),
        PhotoOrigin(installation: 1, display: 3, instance: 3, mount: 4, action: 5),
        PhotoOrigin(installation: 1, display: 2, instance: 4, mount: 4, action: 5),
        PhotoOrigin(installation: 1, display: 2, instance: 3, mount: 5, action: 5),
        PhotoOrigin(installation: 1, display: 2, instance: 3, mount: 4, action: 6),
        nil,
    ] {
        gate.settle(try start(), Reference()) { current }
    }
    gate.settle(try start(), nil) { origin }
    let ticket = try start()
    gate.settle(ticket, Reference()) {
        gate.settle(ticket, Reference()) { origin }
        #expect(gate.begin(origin) { _ in Issue.record("reentry") } == nil)
        gate.cancel()
        return origin
    }
    gate.settle(try start(), Reference()) {
        gate.close()
        return origin
    }
    #expect(cleanups == 9)
}
