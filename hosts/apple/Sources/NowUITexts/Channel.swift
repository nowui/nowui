#if os(macOS) || os(iOS)
import CNowUI
import Darwin

/// 同窗所有根和控件共享一个释放点，换根不能提前销毁仍在使用的通道。
package final class ControlLifetime: Sendable {
    package let channel: Channel

    package init(_ channel: Channel) {
        self.channel = channel
    }

    deinit {
        Task { @MainActor [channel] in channel.controlReleased() }
    }
}

/// 本窗两个端点均在主线程串行使用。交接的字节没有页面准入能力。
@MainActor
package final class Channel {
    package struct Failure: Error, Equatable {
        package let status: UInt32
    }

    private static func check(_ status: UInt32) throws {
        guard status == NOWUI_OK else { throw Failure(status: status) }
    }

    private let config: NowuiConfig
    package var target: NowuiTarget { config.target }
    private let producer: OpaquePointer
    private let consumer: OpaquePointer
    private var outstanding: Set<UInt64> = []
    package private(set) var stopped = false
    package private(set) var destroyed = false
    package private(set) var failure: Failure?
    package private(set) var returned: [NowuiReturn] = []

    package init(target: NowuiTarget, slots: UInt32, bytes: UInt32) throws {
        var cfg = NowuiConfig(version: NOWUI_VERSION, size: UInt32(MemoryLayout<NowuiConfig>.stride),
                              target: target, slots: slots, bytes: bytes)
        var p: OpaquePointer?
        var c: OpaquePointer?
        let size = cfg.size
        try Self.check(nowui_open(&cfg, size, UInt32(MemoryLayout<NowuiMessage>.stride),
                                  UInt32(MemoryLayout<NowuiReturn>.stride), &p, &c))
        guard let p, let c else { throw Failure(status: UInt32(NOWUI_INTERNAL)) }
        config = cfg
        producer = p
        consumer = c
    }

    #if os(macOS)
    package func navigationIndex(_ manifest: [UInt8], _ entry: [UInt8], _ detail: [UInt8],
                                 _ approved: TextInstallation) throws -> NowuiNavigationIndex {
        try readPages(manifest, entry, detail, approved, NowuiNavigationIndex(), nowui_navigation_index)
    }

    package func routeResultIndex(_ manifest: [UInt8], _ entry: [UInt8], _ detail: [UInt8],
                                  _ approved: TextInstallation) throws -> NowuiRouteResultIndex {
        try readPages(manifest, entry, detail, approved, NowuiRouteResultIndex(), nowui_route_result_index)
    }

    @discardableResult
    package func routeStep(_ step: Int, _ frame: NowuiRouteFrame) throws -> UInt32 {
        guard !stopped else { throw TextFailure.unavailable }
        var record = frame
        var outcome: UInt32 = 0
        try Self.check(nowui_route_step(producer, &record, UInt32(MemoryLayout<NowuiRouteFrame>.stride),
                                        UInt32(step), &outcome))
        return outcome
    }

    private func readPages<Index: BitwiseCopyable>(
        _ manifest: [UInt8], _ entry: [UInt8], _ detail: [UInt8], _ approved: TextInstallation,
        _ empty: Index,
        _ read: (OpaquePointer?, NowuiTarget, UnsafePointer<NowuiInstallation>?, UInt32,
                 UnsafePointer<UInt8>?, UInt32, UnsafePointer<UInt8>?, UInt32, UnsafePointer<UInt8>?, UInt32,
                 UnsafeMutablePointer<Index>?, UInt32) -> UInt32
    ) throws -> Index {
        guard !stopped, let m = UInt32(exactly: manifest.count), let a = UInt32(exactly: entry.count),
              let b = UInt32(exactly: detail.count) else { throw TextFailure.unavailable }
        var record = approved.record
        let size = record.size
        var index = empty
        try Self.check(read(producer, target, &record, size, manifest, m, entry, a, detail, b,
                            &index, UInt32(MemoryLayout<Index>.stride)))
        return index
    }

    package func treeIndex(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation) throws
        -> (NowuiLabel, ArraySlice<NowuiTreeNode>) {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var record = approved.record
        let size = record.size
        var index = NowuiTreeIndex()
        var nodes = [NowuiTreeNode](repeating: .init(), count: Int(NOWUI_MAX_LABELS))
        try Self.check(nowui_tree_index(producer, target, &record, size, manifest, m, page, p,
            &index, UInt32(MemoryLayout<NowuiTreeIndex>.stride),
            &nodes, UInt32(MemoryLayout<NowuiTreeNode>.stride), NOWUI_MAX_LABELS))
        guard index.count > 0, index.count <= NOWUI_MAX_LABELS else { throw TextFailure.invalid }
        return (index.label, nodes.prefix(Int(index.count)))
    }

    package func tableIndex(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation) throws
        -> (NowuiTableIndex, [NowuiTableRow], [NowuiLabel]) {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var record = approved.record
        let size = record.size
        var index = NowuiTableIndex()
        var rows = [NowuiTableRow](repeating: .init(), count: Int(NOWUI_MAX_LABELS))
        var labels = [NowuiLabel](repeating: .init(), count: Int(NOWUI_MAX_LABELS))
        try Self.check(nowui_table_index(producer, target, &record, size, manifest, m, page, p,
            &index, UInt32(MemoryLayout<NowuiTableIndex>.stride),
            &rows, UInt32(MemoryLayout<NowuiTableRow>.stride), NOWUI_MAX_LABELS,
            &labels, UInt32(MemoryLayout<NowuiLabel>.stride), NOWUI_MAX_LABELS))
        let r = Int(index.row_count), c = Int(index.column_count)
        guard r > 0, r <= rows.count, c > 0, c <= labels.count / (1 + r) else { throw TextFailure.invalid }
        return (index, Array(rows.prefix(r)), Array(labels.prefix((1 + r) * c)))
    }

    package func inputIndex(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation) throws -> NowuiInputIndex {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var record = approved.record
        let size = record.size
        var index = NowuiInputIndex()
        try Self.check(nowui_input_index(producer, target, &record, size, manifest, m, page, p,
                                         &index, UInt32(MemoryLayout<NowuiInputIndex>.stride)))
        return index
    }

    /// 读取后重核本窗安装。调用方另核展示期和挂载仍属原窗。
    package func dialogIndex(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                             display: UInt64, mount: UInt64,
                             current: @MainActor () -> TextInstallation?) throws -> NowuiDialogIndex {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var index = NowuiDialogIndex()
        index.installation = approved.record
        index.target = target
        index.display = display
        index.mount = mount
        let size = UInt32(MemoryLayout<NowuiDialogIndex>.stride)
        try Self.check(nowui_dialog_index(producer, &index, size, manifest, m, page, p))
        guard current() == approved, !stopped else { throw TextFailure.unavailable }
        return index
    }

    package func pickerIndex(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                             display: UInt64, mount: UInt64,
                             current: @MainActor () -> TextInstallation?) throws -> NowuiPickerIndex {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var index = NowuiPickerIndex()
        index.installation = approved.record
        index.target = target
        index.display = display
        index.mount = mount
        let size = UInt32(MemoryLayout<NowuiPickerIndex>.stride)
        try Self.check(nowui_picker_index(producer, &index, size, manifest, m, page, p))
        guard current() == approved, !stopped else { throw TextFailure.unavailable }
        return index
    }

    package func pickerChange(_ index: NowuiPickerIndex, _ value: String) throws {
        guard index.target.window == target.window, index.target.generation == target.generation
        else { throw TextFailure.unavailable }
        _ = try action(source: UInt64(index.event), mount: index.mount,
                       micros: Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000), bytes: Array(value.utf8))
    }

    package func textFormIndex(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                               display: UInt64, mount: UInt64) throws -> NowuiTextFormIndex {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var index = NowuiTextFormIndex()
        index.installation = approved.record
        index.target = target
        index.display = display
        index.mount = mount
        try Self.check(nowui_text_form_index(producer, &index, UInt32(MemoryLayout<NowuiTextFormIndex>.stride),
                                             manifest, m, page, p))
        return index
    }

    package func switchFormIndex(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                                 display: UInt64, mount: UInt64) throws -> NowuiSwitchFormIndex {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var index = NowuiSwitchFormIndex()
        index.installation = approved.record
        index.target = target
        index.display = display
        index.mount = mount
        let size = UInt32(MemoryLayout<NowuiSwitchFormIndex>.stride)
        try Self.check(nowui_switch_form_index(producer, &index, size, manifest, m, page, p))
        return index
    }

    package func submitSwitchForm(_ index: NowuiSwitchFormIndex, checked: Bool) throws {
        guard index.target.window == target.window, index.target.generation == target.generation
        else { throw TextFailure.unavailable }
        _ = try action(source: UInt64(index.event), mount: index.mount,
                       micros: Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000), bytes: [checked ? 1 : 0])
    }
    #endif

    package func post(source: UInt64, mount: UInt64, micros: Int64, bytes: [UInt8]) throws -> UInt64 {
        guard !stopped else { throw Failure(status: UInt32(NOWUI_CLOSED)) }
        guard bytes.count <= config.bytes else { throw Failure(status: UInt32(NOWUI_LIMIT)) }
        var message = NowuiMessage(target: config.target, source: source, mount: mount, motion: 0, micros: micros)
        var sequence: UInt64 = 0
        var replaced: UInt64 = 0
        try Self.check(nowui_post(producer, &message, bytes, UInt32(bytes.count), &sequence, &replaced))
        outstanding.insert(sequence)
        return sequence
    }

    #if os(macOS)
    /// 同步动作独占本次收发。已有消息仍交给原处理者，不从队首试取。
    package func click(source: UInt64, mount: UInt64, micros: Int64) throws -> (NowuiMessage, UInt64) {
        let input = try action(source: source, mount: mount, micros: micros, bytes: [])
        return (input.message, input.sequence)
    }
    #endif

    private func action(source: UInt64, mount: UInt64, micros: Int64, bytes: [UInt8]) throws
        -> (message: NowuiMessage, bytes: [UInt8], sequence: UInt64) {
        guard outstanding.isEmpty else { throw Failure(status: UInt32(NOWUI_LIMIT)) }
        let sequence = try post(source: source, mount: mount, micros: micros, bytes: bytes)
        let input = try take()
        try reclaim()
        guard sequence == input.sequence, input.message.source == source, input.message.mount == mount,
              input.message.motion == 0, input.bytes == bytes, returned.count == 1,
              returned[0].sequence == sequence, returned[0].end == NOWUI_USED
        else { throw Failure(status: UInt32(NOWUI_STALE)) }
        return input
    }

    /// 使用本次实际取件的序号。发送后可能仍有前序动作排队。
    package func take() throws -> (message: NowuiMessage, bytes: [UInt8], sequence: UInt64) {
        guard !stopped else { throw Failure(status: UInt32(NOWUI_CLOSED)) }
        var message = NowuiMessage()
        var bytes = [UInt8](repeating: 0, count: Int(config.bytes))
        var length: UInt32 = 0
        var sequence: UInt64 = 0
        try Self.check(nowui_take(consumer, &message, &bytes, config.bytes, &length, &sequence))
        guard outstanding.contains(sequence), message.target.window == config.target.window,
              message.target.generation == config.target.generation else {
            throw Failure(status: UInt32(NOWUI_STALE))
        }
        bytes.removeLast(bytes.count - Int(length))
        return (message, bytes, sequence)
    }

    /// 仅保留最近一次回收明细，每个序号必须属于本次安装且尚未归还。
    package func reclaim() throws {
        guard !destroyed else { throw Failure(status: UInt32(NOWUI_CLOSED)) }
        var items = [NowuiReturn](repeating: NowuiReturn(), count: Int(config.slots))
        var count: UInt32 = 0
        var remaining: UInt32 = 0
        try Self.check(nowui_reclaim(producer, &items, config.slots, &count, &remaining))
        returned = Array(items.prefix(Int(count)))
        for item in returned {
            guard item.target.window == config.target.window,
                  item.target.generation == config.target.generation,
                  outstanding.remove(item.sequence) != nil else {
                throw Failure(status: UInt32(NOWUI_STALE))
            }
        }
        guard remaining == outstanding.count else { throw Failure(status: UInt32(NOWUI_INTERNAL)) }
    }

    package func stop() {
        guard !stopped else { return }
        stopped = true
        do {
            try Self.check(nowui_close(producer))
            try Self.check(nowui_detach(consumer))
            try reclaim()
        } catch {
            failure = error as? Failure ?? Failure(status: UInt32(NOWUI_INTERNAL))
        }
    }

    /// 宿主和原生控件都归还所属窗口的引用后才调用。
    package func controlReleased() {
        stop()
        guard !destroyed, failure == nil else { return }
        let status = nowui_destroy(producer)
        if status == NOWUI_OK {
            destroyed = true
        } else {
            failure = Failure(status: status)
        }
    }
}

extension Channel {
    private static let switchSize = UInt32(MemoryLayout<NowuiSwitchFrame>.stride)

    func openSwitch(_ manifest: [UInt8], _ page: [UInt8], frame: inout NowuiSwitchFrame) throws -> OpaquePointer {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.unavailable }
        var handle: OpaquePointer?
        try Self.check(nowui_switch_open(producer, &frame, Self.switchSize, manifest, m, page, p, &handle))
        guard let handle else { throw TextFailure.unavailable }
        return handle
    }

    func proposeSwitch(_ handle: OpaquePointer, frame: inout NowuiSwitchFrame,
                       checked: Bool, user: Bool) throws {
        guard !stopped else { throw TextFailure.unavailable }
        if user {
            let micros = Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000)
            var input = try action(source: UInt64(frame.event), mount: frame.mount,
                                   micros: micros, bytes: [checked ? 1 : 0])
            try Self.check(nowui_switch_propose(producer, handle, &frame, Self.switchSize,
                                                UInt32(input.bytes[0]), &input.message, input.sequence))
        } else {
            try Self.check(nowui_switch_propose(producer, handle, &frame, Self.switchSize,
                                                checked ? 1 : 0, nil, 0))
        }
    }

    func confirmSwitch(_ handle: OpaquePointer, frame: NowuiSwitchFrame) throws {
        guard !stopped else { throw TextFailure.unavailable }
        var issued = frame
        try Self.check(nowui_switch_finish(producer, handle, &issued, Self.switchSize, 1))
    }
}

extension Channel {
    private static let choiceSize = UInt32(MemoryLayout<NowuiChoiceFrame>.stride)
    private static let markSize = UInt32(MemoryLayout<NowuiChoiceMark>.stride)

    func openChoice(_ manifest: [UInt8], _ page: [UInt8], _ state: inout ChoiceSnapshot,
                    _ rows: inout [NowuiListRow]) throws -> OpaquePointer {
        guard !stopped, let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count),
              rows.count == state.marks.count, let capacity = UInt32(exactly: rows.count)
        else { throw TextFailure.unavailable }
        var handle: OpaquePointer?
        try Self.check(nowui_choice_open(producer, &state.frame, Self.choiceSize, manifest, m, page, p,
                                         &rows, UInt32(MemoryLayout<NowuiListRow>.stride),
                                         &state.marks, Self.markSize, capacity, &handle))
        guard let handle else { throw TextFailure.unavailable }
        return handle
    }

    func proposeChoice(_ handle: OpaquePointer, _ state: inout ChoiceSnapshot,
                       _ change: ChoiceChange) throws {
        guard !stopped else { throw TextFailure.unavailable }
        let count = UInt32(state.marks.count)
        switch change {
        case .user(let reference, let checked):
            // source 是被操作的原项，整组处理器仍由 Rust 持有的原帧核实。
            var input = try action(source: UInt64(reference), mount: state.frame.mount,
                                   micros: Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000),
                                   bytes: [checked ? 1 : 0])
            try Self.check(nowui_choice_propose(producer, handle, &state.frame, Self.choiceSize,
                                                &input.message, input.sequence, UInt32(input.bytes[0]),
                                                nil, 0, &state.marks, Self.markSize, count))
        case .publish(let refs):
            try Self.check(nowui_choice_propose(producer, handle, &state.frame, Self.choiceSize,
                                                nil, 0, 0, refs, UInt32(refs.count),
                                                &state.marks, Self.markSize, count))
        }
    }

    func confirmChoice(_ handle: OpaquePointer, _ state: ChoiceSnapshot, _ checked: [UInt8]) throws {
        guard !stopped, checked.count == state.marks.count else { throw TextFailure.unavailable }
        var frame = state.frame
        try Self.check(nowui_choice_finish(producer, handle, &frame, Self.choiceSize, state.marks,
                                           Self.markSize, checked, UInt32(checked.count), 1))
    }
}
#endif
