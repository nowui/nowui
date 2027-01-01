#if os(macOS)
import AppKit
import CNowUI

/// 宿主独立固定的单图安装。换环境、撤权或重授时必须废止原对象。
public final class ImageInstallation: Sendable {
    public struct Member: Sendable {
        let name, file: String
        let width, height: Int
        let directional: Bool
        let digest, svg: [UInt8]

        /// 名称、原文件标识和摘要取自受信具名索引，SVG 是该槽实际取得的自足静态原件。
        public init?(name: String, file: String, width: Int, height: Int,
                     directional: Bool, sha256: [UInt8], svg: [UInt8]) {
            guard !name.isEmpty, name.utf8.count <= NOWUI_MAX_TEXT_BYTES,
                  file.hasSuffix(".svg"), file.utf8.count <= NOWUI_MAX_TEXT_BYTES,
                  width > 0, height > 0, sha256.count == 32, !svg.isEmpty,
                  svg.count <= NOWUI_MAX_BYTES else { return nil }
            self.name = name
            self.file = file
            self.width = width
            self.height = height
            self.directional = directional
            digest = sha256
            self.svg = svg
        }

        fileprivate func withMember(_ use: (UnsafePointer<NowuiImageMember>) -> UInt32) -> UInt32 {
            Array(name.utf8).withUnsafeBufferPointer { name in
                Array(file.utf8).withUnsafeBufferPointer { file in
                    svg.withUnsafeBufferPointer { bytes in
                        var m = NowuiImageMember()
                        m.name = name.baseAddress
                        m.name_length = UInt32(name.count)
                        m.file = file.baseAddress
                        m.file_length = UInt32(file.count)
                        m.original = bytes.baseAddress
                        m.byte_length = UInt32(bytes.count)
                        m.width = UInt64(width)
                        m.height = UInt64(height)
                        m.directional = directional ? 1 : 0
                        withUnsafeMutableBytes(of: &m.sha256) { $0.copyBytes(from: digest) }
                        return withUnsafePointer(to: m, use)
                    }
                }
            }
        }
    }

    /// 单次预留。原件、固有像素、解码位图、绘制暂存分别受限。
    public struct Budget: Sendable {
        let originalBytes, sourcePixels, decodedBytes, scratchBytes, peakBytes: Int

        public init?(originalBytes: Int, sourcePixels: Int, decodedBytes: Int,
                     scratchBytes: Int, peakBytes: Int) {
            guard originalBytes > 0, sourcePixels > 0, decodedBytes > 0,
                  scratchBytes > 0, peakBytes > 0 else { return nil }
            self.originalBytes = originalBytes
            self.sourcePixels = sourcePixels
            self.decodedBytes = decodedBytes
            self.scratchBytes = scratchBytes
            self.peakBytes = peakBytes
        }
    }

    /// 仅限当前安装另行核准的独立单色图标。两色是宿主根据实际外观和
    /// 系统覆盖核准的 Page.surface 和 boundary.base，均为不透明 sRGB 0xRRGGBB。
    public struct MonochromeBoundary: Sendable {
        let appearance: NSAppearance.Name
        let direction: NSUserInterfaceLayoutDirection
        let surface, foreground: CGColor

        // 同名外观也可能切换系统对比度。此快照只用于失效核对，不能代替宿主批准。
        private let increasedContrast = NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast

        var currentContrast: Bool {
            increasedContrast == NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast
        }

        public init?(appearance: NSAppearance.Name, direction: NSUserInterfaceLayoutDirection,
                     surfaceRGB: UInt32, boundaryRGB: UInt32) {
            guard surfaceRGB <= 0xffffff, boundaryRGB <= 0xffffff else { return nil }
            func color(_ rgb: UInt32) -> (color: CGColor, luminance: Double) {
                func linear(_ v: Double) -> Double {
                    v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
                }
                let r = Double(rgb >> 16) / 255
                let g = Double((rgb >> 8) & 255) / 255
                let b = Double(rgb & 255) / 255
                let y = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
                return (CGColor(srgbRed: r, green: g, blue: b, alpha: 1), y)
            }
            let bg = color(surfaceRGB), fg = color(boundaryRGB)
            let dark = min(bg.luminance, fg.luminance)
            let light = max(bg.luminance, fg.luminance)
            guard (light + 0.05) / (dark + 0.05) >= 3 else { return nil }
            self.appearance = appearance
            self.direction = direction
            surface = bg.color
            foreground = fg.color
        }
    }

    let installation: TextInstallation
    let permission, environment: UInt64
    let source: Member
    let fallback: Member?
    let width, height, pixelWidth, pixelHeight, rowBytes: Int
    let label: String?
    let budget: Budget
    let monochrome: MonochromeBoundary?
    private let approvedArchive, installedArchive: [UInt8]

    /// 宿主在取件前核对当前的应用、渠道、构建、目标、格式和各用途权利。
    /// approvedArchive 来自原批准，installedArchive 来自本次实际安装。
    public init?(installation: TextInstallation, permission: UInt64, environment: UInt64,
                 approvedArchive: [UInt8], installedArchive: [UInt8],
                 source: Member, fallback: Member?, width: Int, height: Int, label: String?,
                 pixelWidth: Int, pixelHeight: Int, rowBytes: Int, budget: Budget,
                 monochrome: MonochromeBoundary? = nil) {
        guard permission != 0, environment != 0, approvedArchive.count == 32, installedArchive.count == 32,
              width > 0, height > 0, pixelWidth > 0, pixelHeight > 0, rowBytes > 0,
              UInt32(exactly: pixelWidth) != nil, UInt32(exactly: pixelHeight) != nil,
              label?.isEmpty != true, (label?.utf8.count ?? 0) <= NOWUI_MAX_TEXT_BYTES,
              monochrome == nil || fallback == nil
        else { return nil }
        self.installation = installation
        self.permission = permission
        self.environment = environment
        self.approvedArchive = approvedArchive
        self.installedArchive = installedArchive
        self.source = source
        self.fallback = fallback
        self.width = width
        self.height = height
        self.label = label
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.rowBytes = rowBytes
        self.budget = budget
        self.monochrome = monochrome
    }

    func check(current: TextInstallation, manifest: [UInt8], page: [UInt8]) throws {
        guard let m = UInt32(exactly: manifest.count), let p = UInt32(exactly: page.count)
        else { throw TextFailure.invalid }
        var record = current.record
        let size = record.size
        let result = source.withMember { primary in
            Array((label ?? "").utf8).withUnsafeBufferPointer { bytes -> UInt32 in
                func verify(_ backup: UnsafePointer<NowuiImageMember>?) -> UInt32 {
                    var a = NowuiImageApproval()
                    a.approved = installation.record
                    a.source = primary
                    a.fallback = backup
                    a.label = bytes.baseAddress
                    a.label_length = UInt32(bytes.count)
                    a.approval = permission
                    a.width = UInt64(width)
                    a.height = UInt64(height)
                    a.pixel_width = UInt32(pixelWidth)
                    a.pixel_height = UInt32(pixelHeight)
                    a.row_bytes = UInt64(rowBytes)
                    a.original_bytes = UInt64(budget.originalBytes)
                    a.source_pixels = UInt64(budget.sourcePixels)
                    a.decoded_bytes = UInt64(budget.decodedBytes)
                    a.scratch_bytes = UInt64(budget.scratchBytes)
                    a.peak_bytes = UInt64(budget.peakBytes)
                    withUnsafeMutableBytes(of: &a.archive_sha256) { $0.copyBytes(from: approvedArchive) }
                    withUnsafeMutableBytes(of: &a.installed_sha256) { $0.copyBytes(from: installedArchive) }
                    let check = monochrome == nil ? nowui_check_image : nowui_check_monochrome_icon
                    return check(&record, size, manifest, m, page, p, &a,
                        UInt32(MemoryLayout<NowuiImageApproval>.stride), UInt32(MemoryLayout<NowuiImageMember>.stride))
                }
                if let fallback { return fallback.withMember(verify) }
                return verify(nil)
            }
        }
        guard result == NOWUI_OK else { throw TextFailure.native(result) }
    }
}
#endif
