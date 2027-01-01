using System.Runtime.InteropServices;

namespace NowUI.Windows;

/// <summary>只持有已核准格式的 UTC 原文。显示文字和事件时间均不参与比较。</summary>
public sealed partial record UTCInstant : IComparable<UTCInstant>
{
    [LibraryImport("nowui_client")]
    private static unsafe partial uint nowui_check_instant(byte* data, uint length);

    private readonly byte[] bytes;

    private UTCInstant(byte[] bytes) => this.bytes = bytes;

    public static unsafe UTCInstant? FromUtf8(ReadOnlySpan<byte> utf8)
    {
        if (utf8.Length != 27) return null;
        var copy = utf8.ToArray();
        fixed (byte* data = copy)
            return nowui_check_instant(data, (uint)copy.Length) == 0 ? new UTCInstant(copy) : null;
    }

    public byte[] Utf8 => bytes.AsSpan().ToArray();

    public int CompareTo(UTCInstant? other) => other is null ? 1 : bytes.AsSpan().SequenceCompareTo(other.bytes);

    public bool Equals(UTCInstant? other) => other is not null && bytes.AsSpan().SequenceEqual(other.bytes);

    public override int GetHashCode()
    {
        var hash = new HashCode();
        hash.AddBytes(bytes);
        return hash.ToHashCode();
    }

    public override string ToString() => nameof(UTCInstant);
}
