#if os(macOS)
import AppKit
import NowUITexts

public typealias TextInstallation = NowUITexts.TextInstallation
public typealias UTCInstant = NowUITexts.UTCInstant
typealias TextFailure = NowUITexts.TextFailure

private final class StaticLabel: NSTextField {
    var lifetime: ControlLifetime?
}

final class StaticRoot: NSStackView {
    private var lifetime: ControlLifetime?

    override func viewWillMove(toWindow other: NSWindow?) {
        if window != nil && window !== other {
            isHidden = true
            for case let label as StaticLabel in arrangedSubviews { label.stringValue = "" }
        }
        super.viewWillMove(toWindow: other)
    }

    static func read(_ manifest: [UInt8], _ page: [UInt8], _ approved: TextInstallation,
                     _ current: @MainActor () -> TextInstallation?,
                     _ lifetime: ControlLifetime) throws -> StaticRoot {
        let labels = try TextReader.read(manifest, page, approved, current)
        let root = StaticRoot()
        root.lifetime = lifetime
        root.orientation = .vertical
        root.alignment = .leading
        for label in labels {
            let field = StaticLabel(labelWithString: label.value)
            field.identifier = .init(String(label.reference))
            field.lifetime = lifetime
            root.addArrangedSubview(field)
        }
        return root
    }
}
#endif
