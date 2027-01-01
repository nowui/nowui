using System.Runtime.InteropServices;
using System.Text;

namespace NowUI.Windows;

/// <summary>由宿主独立批准的安装记录。更换安装时不能复用代次。</summary>
public sealed record TextInstallation(ulong Generation, string ManifestSha256,
    string BuildId, string SdkAbi, string Theme);

internal readonly record struct Label(uint Reference, string Text);
internal readonly record struct InputBinding(uint Input, uint Echo, string Name);

// 与 nowui_client.h 对齐。指针仅在本次调用内有效，句柄始终留在创建线程。
internal static unsafe partial class TextReader
{
    private struct Record
    {
        public uint Version, Size, Target;
        public ulong Generation;
        public fixed byte Digest[32], Build[64], Abi[64], Theme[64];
    }

    private struct Slice
    {
        public uint Reference, Offset, Length;
    }

    private struct InputIndex
    {
        public uint State, Input, Read, Event, Parameter, Update, Argument, Echo;
        public Slice Initial, Label;
    }

    [LibraryImport("nowui_client")]
    private static partial uint nowui_scene_input_index(Record* record, uint size, byte* manifest,
        uint manifestLength, byte* page, uint pageLength, InputIndex* index, uint indexSize);

    [LibraryImport("nowui_client")]
    private static partial uint nowui_admit_texts(Record* record, uint size, byte* manifest,
        uint manifestLength, byte* page, uint pageLength, nint* handle);

    [LibraryImport("nowui_client")]
    private static partial uint nowui_read_texts(nint handle, Record* record, uint size, uint page,
        Slice* labels, uint capacity, uint* count, byte* text, uint bytes);

    [LibraryImport("nowui_client")]
    private static partial uint nowui_release_texts(nint handle);

    private static Record Windows(TextInstallation installation)
    {
        foreach (var id in new[] { installation.ManifestSha256, installation.BuildId,
                     installation.SdkAbi, installation.Theme })
        {
            if (id is not { Length: 64 } || !id.All(char.IsAsciiHexDigitLower))
                throw new ArgumentException("安装摘要无效");
        }
        ArgumentOutOfRangeException.ThrowIfZero(installation.Generation);
        var record = new Record
        {
            Version = 1, Size = (uint)sizeof(Record), Target = 2, Generation = installation.Generation,
        };
        Convert.FromHexString(installation.ManifestSha256).CopyTo(new Span<byte>(record.Digest, 32));
        Encoding.ASCII.GetBytes(installation.BuildId, new Span<byte>(record.Build, 64));
        Encoding.ASCII.GetBytes(installation.SdkAbi, new Span<byte>(record.Abi, 64));
        Encoding.ASCII.GetBytes(installation.Theme, new Span<byte>(record.Theme, 64));
        return record;
    }

    private static void Check(uint status)
    {
        if (status != 0) throw new InvalidOperationException($"页块读取失败，状态码 {status}");
    }

    internal static InputBinding ReadInput(ReadOnlySpan<byte> manifest, ReadOnlySpan<byte> page,
        TextInstallation approved)
    {
        var record = Windows(approved);
        InputIndex index;
        fixed (byte* m = manifest, p = page)
            Check(nowui_scene_input_index(&record, record.Size, m, (uint)manifest.Length,
                p, (uint)page.Length, &index, (uint)sizeof(InputIndex)));
        if (index.Initial.Length != 0) throw new InvalidOperationException("输入初值必须为空");
        var name = page.Slice(checked((int)index.Label.Offset), checked((int)index.Label.Length));
        return new(index.Input, index.Echo, new UTF8Encoding(false, true).GetString(name));
    }

    internal static Label[] Read(ReadOnlySpan<byte> manifest, ReadOnlySpan<byte> page,
        TextInstallation approved, Func<TextInstallation?> current)
    {
        var record = Windows(approved);
        nint handle = 0;
        fixed (byte* m = manifest, p = page)
            Check(nowui_admit_texts(&record, record.Size, m, (uint)manifest.Length,
                p, (uint)page.Length, &handle));
        try
        {
            if (current() != approved) throw new InvalidOperationException("原安装已失效");
            var ranges = new Slice[512];
            var bytes = new byte[49152];
            uint count = 0;
            fixed (Slice* labels = ranges)
            fixed (byte* text = bytes)
                Check(nowui_read_texts(handle, &record, record.Size, 1, labels, (uint)ranges.Length,
                    &count, text, (uint)bytes.Length));
            var utf8 = new UTF8Encoding(false, true);
            var decoded = new Dictionary<(uint, uint), string>();
            var result = new Label[count];
            for (var i = 0; i < count; i++)
            {
                var range = ranges[i];
                var key = (range.Offset, range.Length);
                if (!decoded.TryGetValue(key, out var value))
                {
                    value = utf8.GetString(bytes, checked((int)range.Offset), checked((int)range.Length));
                    decoded.Add(key, value);
                }
                result[i] = new Label(range.Reference, value);
            }
            return result;
        }
        finally
        {
            Check(nowui_release_texts(handle));
        }
    }
}
