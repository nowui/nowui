#if os(macOS)
import AppKit
import CNowUI
import NowUITexts

/// 控件可能被 AppKit 单独保留，最后一个控件释放后才归还窗口通道。
private final class Caption: NSTextField { var lifetime: ControlLifetime? }
private final class Action: NSButton { var lifetime: ControlLifetime? }

final class StateRoot: NSView {
    let label: NSTextField
    let button: NSButton
    let installedSize: NSSize
    override var isFlipped: Bool { true }

    init(size: NSSize, lifetime: ControlLifetime) {
        let text = Caption(wrappingLabelWithString: "")
        let action = Action(title: "", target: nil, action: nil)
        text.lifetime = lifetime
        action.lifetime = lifetime
        action.isEnabled = false
        text.maximumNumberOfLines = 0
        installedSize = size
        label = text
        button = action
        super.init(frame: NSRect(origin: .zero, size: size))
        addSubview(label)
        addSubview(button)
    }

    required init?(coder: NSCoder) { nil }

    func suspend() {
        button.target = nil
        button.action = nil
        button.isEnabled = false
        isHidden = true
    }

    private func value(_ slice: NowuiLabel, _ data: [UInt8]) throws -> String {
        let start = Int(slice.offset), end = start + Int(slice.length)
        guard end <= data.count, let text = String(bytes: data[start..<end], encoding: .utf8)
        else { throw TextFailure.invalid }
        return text
    }

    func measure(_ f: inout NowuiStateFrame, data: [UInt8], gap: CGFloat) throws {
        let width = bounds.width
        let text = NSTextField(wrappingLabelWithString: try value(f.text, data))
        text.maximumNumberOfLines = 0
        let action = NSButton(title: try value(f.title, data), target: nil, action: nil)
        guard let cell = text.cell else { throw TextFailure.invalid }
        let height = ceil(cell.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: .greatestFiniteMagnitude)).height)
        let fit = action.fittingSize
        guard fit.width <= width, width > 0, fit.height > 0 else { throw TextFailure.unavailable }
        text.frame.size = NSSize(width: width, height: height)
        action.frame.size = NSSize(width: width, height: fit.height)
        f.width = width
        f.height = bounds.height
        f.gap = gap
        f.measured_text = NowuiMeasured(environment: f.environment, width: width, height: height,
            first: text.firstBaselineOffsetFromTop, last: height - text.lastBaselineOffsetFromBottom)
        f.measured_button = NowuiMeasured(environment: f.environment, width: fit.width, height: fit.height,
            first: action.firstBaselineOffsetFromTop, last: fit.height - action.lastBaselineOffsetFromBottom)
    }

    func apply(_ f: NowuiStateFrame, data: [UInt8]) throws {
        if f.text_changes != 0 {
            label.identifier = .init(String(f.read))
            label.stringValue = try value(f.text, data)
            label.frame = NSRect(x: 0, y: 0, width: f.width, height: f.measured_text.height)
        }
        if f.button_changes != 0 {
            button.identifier = .init(String(f.button))
            button.title = try value(f.title, data)
            button.frame = NSRect(x: 0, y: f.button_y, width: f.width, height: f.measured_button.height)
        }
    }

    func confirm(_ f: NowuiStateFrame, data: [UInt8]) throws {
        let text = try value(f.text, data), title = try value(f.title, data)
        let measure = NSRect(x: 0, y: 0, width: f.width, height: .greatestFiniteMagnitude)
        guard let cell = label.cell, ceil(cell.cellSize(forBounds: measure).height) == f.measured_text.height,
              label.firstBaselineOffsetFromTop == f.measured_text.first,
              label.frame.height - label.lastBaselineOffsetFromBottom == f.measured_text.last,
              button.fittingSize == NSSize(width: f.measured_button.width, height: f.measured_button.height),
              button.firstBaselineOffsetFromTop == f.measured_button.first,
              button.frame.height - button.lastBaselineOffsetFromBottom == f.measured_button.last,
              label.superview === self, button.superview === self,
              label.identifier?.rawValue == String(f.read), button.identifier?.rawValue == String(f.button),
              label.stringValue.utf8.elementsEqual(text.utf8), button.title.utf8.elementsEqual(title.utf8),
              label.frame == NSRect(x: 0, y: 0, width: f.width, height: f.measured_text.height),
              button.frame == NSRect(x: 0, y: f.button_y, width: f.width, height: f.measured_button.height),
              !isHidden, !label.isHidden, !button.isHidden else { throw TextFailure.invalid }
    }
}
#endif
