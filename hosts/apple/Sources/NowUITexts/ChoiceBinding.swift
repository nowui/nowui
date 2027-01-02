#if os(macOS) || os(iOS)
import CNowUI
import Foundation

/// 单选保留一个原键，多选保留选中顺序。原键按 UTF-8 字节区分。
public enum ChoiceValue: Sendable {
    case radio(String)
    case checkbox([String])
}

struct ChoiceSnapshot {
    var frame = NowuiChoiceFrame()
    var marks = [NowuiChoiceMark](repeating: .init(), count: Int(NOWUI_MAX_CHOICES))
}

enum ChoiceChange {
    case user(UInt32, Bool)
    case publish([UInt32])
}

@MainActor
package final class ChoiceBinding {
    package struct Option {
        package let reference: UInt32
        let key: String
        package let label: String
    }

    private let channel: Channel
    private var handle: OpaquePointer?
    private var references: [[UInt8]: UInt32] = [:]
    package private(set) var options: [Option] = []
    package private(set) var name: String
    private var state: ChoiceSnapshot
    package private(set) var value: ChoiceValue?
    package var stopped: Bool { handle == nil }
    package var multiple: Bool { state.frame.multiple == 1 }
    package var enabled: Bool { state.frame.disabled == 0 }
    package private(set) var applying = false
    private var rendering = false
    private weak var surface: (any ChoiceSurface)?
    private var actions: [ChoiceAction] = []
    private var report: (@MainActor (Error) -> Void)?

    package init(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                 _ channel: Channel, display: UInt64, mount: UInt64) throws {
        func text(_ offset: UInt32, _ length: UInt32) throws -> String {
            let end = Int(offset) + Int(length)
            guard end <= page.count, let s = String(bytes: page[Int(offset)..<end], encoding: .utf8)
            else { throw TextFailure.invalid }
            return s
        }
        var first = ChoiceSnapshot()
        first.frame.installation = approved.record
        first.frame.target = channel.target
        first.frame.display = display
        first.frame.mount = mount
        var rows = [NowuiListRow](repeating: .init(), count: first.marks.count)
        let opened = try channel.openChoice(manifest, page, &first, &rows)
        do {
            let count = Int(first.frame.count)
            guard count <= rows.count else { throw TextFailure.invalid }
            name = try text(first.frame.label.offset, first.frame.label.length)
            for (i, row) in rows.prefix(count).enumerated() {
                let key = try text(row.key_offset, row.key_length)
                guard row.reference == first.marks[i].reference,
                      references.updateValue(row.reference, forKey: Array(key.utf8)) == nil
                else { throw TextFailure.invalid }
                options.append(Option(reference: row.reference, key: key,
                                      label: try text(row.text_offset, row.text_length)))
            }
            first.marks = Array(first.marks.prefix(count))
        } catch {
            nowui_choice_release(opened)
            throw error
        }
        self.channel = channel
        handle = opened
        state = first
    }

    isolated deinit {
        if let handle { nowui_choice_release(handle) }
    }

    private func fill(_ input: ChoiceValue) throws -> ChoiceSnapshot {
        let keys: [String]
        switch (multiple, input) {
        case (false, .radio(let key)): keys = [key]
        case (true, .checkbox(let selection)): keys = selection
        default: throw TextFailure.invalid
        }
        guard keys.count <= options.count else { throw TextFailure.invalid }
        var remaining = Int(NOWUI_MAX_TEXT_BYTES)
        let refs = try keys.map { key in
            let bytes = Array(key.utf8.prefix(remaining + 1))
            guard bytes.count <= remaining, let reference = references[bytes] else { throw TextFailure.invalid }
            remaining -= bytes.count
            return reference
        }
        return try propose(.publish(refs))
    }

    private func propose(_ change: ChoiceChange) throws -> ChoiceSnapshot {
        guard let handle else { throw TextFailure.unavailable }
        var next = state
        try channel.proposeChoice(handle, &next, change)
        return next
    }

    private func confirm(_ next: ChoiceSnapshot, checked: [UInt8]) throws {
        guard let handle, next.marks.count == options.count else { throw TextFailure.unavailable }
        // 控件只能回读选中位。整组次序取自本次提案，不能按控件遍历顺序重建。
        let count = next.marks.count(where: { $0.rank != 0 })
        var keys = [String](repeating: "", count: count)
        guard multiple || count == 1 else { throw TextFailure.invalid }
        for (option, mark) in zip(options, next.marks) where mark.rank != 0 {
            let index = Int(mark.rank) - 1
            guard keys.indices.contains(index), keys[index].isEmpty else { throw TextFailure.invalid }
            keys[index] = option.key
        }
        try channel.confirmChoice(handle, next, checked)
        state = next
        value = multiple ? .checkbox(keys) : .radio(keys[0])
    }

    package func start(_ view: any ChoiceSurface, report: @escaping @MainActor (Error) -> Void) throws {
        guard surface == nil, value == nil, !stopped else { throw TextFailure.unavailable }
        surface = view
        self.report = report
        try apply(.first)
    }

    package func publish(_ input: ChoiceValue) throws {
        try apply(.publish(input))
    }

    private enum Update {
        case first
        case publish(ChoiceValue)
        case user(ChoiceAction, AnyObject)
    }

    fileprivate func activated(_ source: ChoiceAction, _ sender: AnyObject) {
        guard !applying, !stopped else { return }
        do { try apply(.user(source, sender)) }
        catch {
            // 核验中原挂载可能已结束，不能预留旧展示的错误回调。
            let notify = report
            stop()
            notify?(error)
        }
    }

    private func requireMount(_ view: any ChoiceSurface) throws {
        guard !stopped, try view.checkMount(first: value == nil), !stopped, surface === view
        else { throw TextFailure.unavailable }
    }

    private func apply(_ update: Update) throws {
        guard !applying, !stopped, let view = surface else { throw TextFailure.unavailable }
        applying = true
        defer { applying = false }
        func render(_ checked: [Bool], _ targets: [ChoiceAction]) throws {
            // 写控件时可能同步停用。等本轮最后一次属性写完再清空一次。
            rendering = true
            view.render(checked, targets)
            rendering = false
            if stopped {
                view.clear()
                throw TextFailure.unavailable
            }
        }
        do {
            try requireMount(view)
            let next: ChoiceSnapshot
            switch update {
            case .first:
                next = state
            case .publish(let input):
                next = try fill(input)
            case .user(let source, let sender):
                let i = source.index
                guard actions.indices.contains(i), view.control(at: i) === sender else { return }
                let bits = try view.read(actions)
                try requireMount(view)
                guard bits.count == options.count, bits[i] <= 1 else { throw TextFailure.invalid }
                let checked = bits[i] == 1
                // 旧动作只可复原仍挂载的原组，不能借同值回填后的新帧派发。
                guard enabled, actions[i] === source,
                      checked != (state.marks[i].rank != 0), multiple || checked else {
                    let previous: [UInt8] = state.marks.map { $0.rank == 0 ? 0 : 1 }
                    if bits != previous {
                        try render(previous.map { $0 == 1 }, actions)
                        guard try view.read(actions) == previous else { throw TextFailure.unavailable }
                        try requireMount(view)
                    }
                    return
                }
                next = try propose(.user(options[i].reference, checked))
            }
            let targets = options.indices.map { ChoiceAction(self, $0) }
            try render(next.marks.map { $0.rank != 0 }, targets)
            let actual = try view.read(targets)
            try requireMount(view)
            try confirm(next, checked: actual)
            actions = targets
        } catch {
            if case .user = update { throw error }
            stop()
            throw error
        }
    }

    package func stop() {
        guard let handle else { return }
        self.handle = nil
        value = nil
        options = []
        references = [:]
        name = ""
        actions = []
        report = nil
        if !rendering { surface?.clear() }
        surface = nil
        nowui_choice_release(handle)
    }
}

/// 每个目标只代表一轮确认中的一个原控件。两个平台都先写入再按候选原序回读。
@MainActor
package final class ChoiceAction: NSObject {
    fileprivate let index: Int
    private weak var binding: ChoiceBinding?

    fileprivate init(_ binding: ChoiceBinding, _ index: Int) {
        self.binding = binding
        self.index = index
    }

    @objc package func changed(_ sender: AnyObject) { binding?.activated(self, sender) }
}

@MainActor
package protocol ChoiceSurface: AnyObject {
    func control(at index: Int) -> AnyObject
    func checkMount(first: Bool) throws -> Bool
    func render(_ checked: [Bool], _ actions: [ChoiceAction])
    func read(_ actions: [ChoiceAction]) throws -> [UInt8]
    func clear()
}
#endif
