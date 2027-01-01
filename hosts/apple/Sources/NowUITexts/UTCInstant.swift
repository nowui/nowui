import CNowUI

/// 跨端传值用完整的 UTC 原文。展示可以缩短小数位，恢复、比较和回传始终用这份字节。
public struct UTCInstant: Sendable, Comparable {
    public let utf8: [UInt8]

    public init?(utf8: [UInt8]) {
        guard utf8.count == 27, nowui_check_instant(utf8, UInt32(utf8.count)) == NOWUI_OK else { return nil }
        self.utf8 = utf8
    }

    public static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.utf8.lexicographicallyPrecedes(rhs.utf8)
    }
}
