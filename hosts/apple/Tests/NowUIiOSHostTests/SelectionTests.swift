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
    let first = try #require(a.begin(origin) { _, result in
        #expect(result == nil)
        cleanups += 1
    })
    let second = try #require(b.begin(origin) { _, result in
        #expect(result != nil)
        accepted += 1
    })
    a.settle(second, Reference()) { origin }
    #expect(cleanups == 0)
    #expect(!b.cancel(first))
    #expect(!a.cancel(first))
    #expect(a.presented(first))
    #expect(!a.presented(first))
    #expect(!a.cancel(first))
    weak var refused: Reference?
    do {
        let resource = Reference()
        refused = resource
        #expect(a.begin(origin) { _, _ in
            _ = withExtendedLifetime(resource) { Issue.record("overlap") }
        } == nil)
    }
    #expect(refused == nil)
    weak var late: Reference?
    do {
        let value = Reference()
        late = value
        a.settle(first, value) { origin }
    }
    #expect(late == nil && cleanups == 1)
    let next = try #require(a.begin(origin) { _, result in
        #expect(result == nil)
        cleanups += 1
    })
    a.settle(first, Reference()) { origin }
    #expect(cleanups == 1)
    a.close()
    #expect(!a.presented(next))
    #expect(!a.cancel(next))
    do {
        let value = Reference()
        late = value
        a.settle(next, value) { origin }
    }
    #expect(late == nil)
    #expect(cleanups == 2)
    #expect(a.begin(origin) { _, _ in Issue.record("closed") } == nil)
    b.settle(second, Reference()) { origin }
    b.settle(second, Reference()) { origin }
    #expect(accepted == 1)
}

@Test @MainActor
func recheckBeforeHandoff() throws {
    let origin = try #require(PhotoOrigin(installation: 1, display: 2, instance: 3, mount: 4, action: 5))
    let gate = Selection<Reference>()
    var cleanups = 0
    func start() throws -> PhotoTicket {
        try #require(gate.begin(origin) { _, result in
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
        #expect(gate.begin(origin) { _, _ in Issue.record("reentry") } == nil)
        #expect(!gate.cancel(ticket))
        return origin
    }
    gate.settle(try start(), Reference()) {
        gate.close()
        return origin
    }
    #expect(cleanups == 9)
}

@Test @MainActor
func originalTicketOnly() throws {
    let origin = try #require(PhotoOrigin(installation: 1, display: 1, instance: 1, mount: 1, action: 1))
    let gate = Selection<Reference>()
    var replies: [PhotoTicket] = []
    let first = try #require(gate.begin(origin) { ticket, value in
        replies.append(ticket)
        #expect(value == nil)
        gate.settle(ticket, Reference()) { origin }
        #expect(gate.begin(origin) { _, _ in Issue.record("reentry") } == nil)
    })
    #expect(!gate.presented(first))
    #expect(gate.cancel(first))
    #expect(!gate.beginDismissal(first))
    gate.settle(first, nil) { origin }

    let next = try #require(gate.begin(origin) { ticket, value in
        replies.append(ticket)
        #expect(value != nil)
    })
    #expect(next !== first)
    #expect(!gate.presented(first))
    #expect(!gate.presented(next))
    #expect(!gate.cancel(first))
    #expect(gate.beginDismissal(next))
    gate.settle(first, nil) { origin }
    gate.settle(next, Reference()) { origin }
    try #require(replies.count == 2)
    #expect(replies[0] === first && replies[1] === next)
}

@Test @MainActor
func cancellationDuringDismissal() throws {
    let origin = try #require(PhotoOrigin(installation: 1, display: 1, instance: 1, mount: 1, action: 1))
    let gate = Selection<Reference>()
    var cleanups = 0
    let ticket = try #require(gate.begin(origin) { _, value in
        cleanups += 1
        #expect(value == nil)
    })
    #expect(!gate.presented(ticket))
    #expect(gate.beginDismissal(ticket))
    #expect(!gate.cancel(ticket))
    #expect(cleanups == 0 && gate.pending === ticket)
    gate.settle(ticket, Reference()) { origin }
    #expect(cleanups == 1 && gate.pending == nil)
}

@Test @MainActor
func deferredPhotoPresentation() throws {
    let origin = try #require(PhotoOrigin(installation: 1, display: 1, instance: 1, mount: 1, action: 1))
    let gate = Selection<Reference>()
    var replies: [PhotoTicket] = []
    func start() throws -> PhotoTicket {
        try #require(gate.begin(origin) { ticket, value in
            #expect(value == nil)
            replies.append(ticket)
        })
    }

    let failed = try start()
    do {
        let dropped = PhotoPresentation { appeared in
            #expect(!appeared)
            gate.settle(failed, nil) { nil }
        }
        withExtendedLifetime(dropped) { #expect(replies.isEmpty) }
    }
    #expect(replies.count == 1 && replies.last === failed)

    let cancelled = try start()
    var completions = 0
    do {
        let delayed = PhotoPresentation { appeared in
            completions += 1
            #expect(appeared && gate.presented(cancelled))
        }
        #expect(!gate.cancel(cancelled))
        #expect(!gate.awaitingResult && !gate.dismissing && gate.pending === cancelled)
        delayed.appeared()
        delayed.appeared()
    }
    #expect(completions == 1 && gate.dismissing && replies.count == 1)
    gate.settle(cancelled, Reference()) { origin }
    #expect(replies.count == 2 && replies.last === cancelled)

    let closed = try start()
    let late = PhotoPresentation { appeared in
        #expect(appeared && !gate.presented(closed))
    }
    gate.close()
    late.appeared()
    #expect(replies.count == 3 && replies.last === closed && gate.pending == nil)
}
