import AppKit
import CNowUI

/// 由宿主独立批准的安装信息。每次安装使用不可复用的非零代次。
public struct TextInstallation: Equatable, Sendable {
    private let generation: UInt64
    private let digest: [UInt8]
    private let build: String
    private let abi: String
    private let theme: String

    public init?(generation: UInt64, manifestSHA256: [UInt8], buildID: String,
                 sdkABI: String, theme: String) {
        guard generation > 0, manifestSHA256.count == 32,
              [buildID, sdkABI, theme].allSatisfy({ id in
                  id.utf8.count == 64 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
              }) else { return nil }
        self.generation = generation
        digest = manifestSHA256
        build = buildID
        abi = sdkABI
        self.theme = theme
    }

    fileprivate var record: NowuiInstallation {
        var r = NowuiInstallation()
        r.version = NOWUI_VERSION
        r.size = UInt32(MemoryLayout<NowuiInstallation>.stride)
        r.target = UInt32(NOWUI_MACOS)
        r.generation = generation
        withUnsafeMutableBytes(of: &r.manifest_sha256) { $0.copyBytes(from: digest) }
        withUnsafeMutableBytes(of: &r.build_id) { $0.copyBytes(from: build.utf8) }
        withUnsafeMutableBytes(of: &r.sdk_abi) { $0.copyBytes(from: abi.utf8) }
        withUnsafeMutableBytes(of: &r.theme) { $0.copyBytes(from: theme.utf8) }
        return r
    }
}

enum TextFailure: Error {
    case unavailable, invalid
    case native(UInt32)
}

private final class StaticLabel: NSTextField {
    var lifetime: ControlLifetime?
}

final class StaticRoot: NSStackView {
    private var lifetime: ControlLifetime?

    static func read(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                     _ current: @MainActor () -> TextInstallation?,
                     _ lifetime: ControlLifetime) throws -> StaticRoot {
        guard let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.invalid }
        var record = approved.record
        let size = record.size
        var handle: OpaquePointer?
        let status = nowui_admit_texts(&record, size, manifest, m, page, p, &handle)
        guard status == NOWUI_OK, let handle else { throw TextFailure.native(status) }

        let result = Result {
            guard let actual = current(), actual == approved else { throw TextFailure.unavailable }
            var latest = actual.record
            var labels = [NowuiLabel](repeating: NowuiLabel(), count: Int(NOWUI_MAX_LABELS))
            var bytes = [UInt8](repeating: 0, count: Int(NOWUI_MAX_TEXT_BYTES))
            var count: UInt32 = 0
            let status = nowui_read_texts(handle, &latest, size, 1, &labels, NOWUI_MAX_LABELS,
                                          &count, &bytes, NOWUI_MAX_TEXT_BYTES)
            guard status == NOWUI_OK else { throw TextFailure.native(status) }
            guard count > 0, count <= NOWUI_MAX_LABELS else { throw TextFailure.invalid }
            let root = StaticRoot()
            root.lifetime = lifetime
            root.orientation = .vertical
            root.alignment = .leading
            var seen = Set<UInt32>()
            var decoded: [Range<Int>: String] = [:]
            for label in labels.prefix(Int(count)) {
                let start = Int(label.offset)
                let end = start + Int(label.length)
                guard label.reference != 0, seen.insert(label.reference).inserted,
                      end <= bytes.count else { throw TextFailure.invalid }
                // 同一段只解码一次。引用仍独立，不能以文本作控件身份。
                let range = start..<end
                guard let value = decoded[range] ?? String(bytes: bytes[range], encoding: .utf8)
                else { throw TextFailure.invalid }
                decoded[range] = value
                let field = StaticLabel(labelWithString: value)
                field.identifier = .init(String(label.reference))
                field.lifetime = lifetime
                root.addArrangedSubview(field)
            }
            return root
        }
        let released = nowui_release_texts(handle)
        guard released == NOWUI_OK else { throw TextFailure.native(released) }
        return try result.get()
    }
}
