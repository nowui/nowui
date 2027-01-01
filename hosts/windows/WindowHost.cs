using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace NowUI.Windows;

/// <summary>每个已加载的 WinUI 窗口独立创建。专用容器每次只承载一页。</summary>
public sealed partial class WindowHost : IDisposable
{
    private readonly Window window;
    private readonly AppWindow appWindow;
    private readonly XamlRoot root;
    private readonly ContentControl surface;
    private readonly Func<TextInstallation?> installation;
    private readonly Action<CloseRequest> confirm;
    private readonly CloseGate gate = new();
    private ScrollViewer? content;
    private InputView? input;
    private bool mounting;
    private bool withdrawn;
    private bool disposed;
    private bool closing;

    public DispatcherQueue Dispatcher { get; }
    public event Action? GeometryChanged;
    public Exception? CloseError { get; private set; }

    public WindowHost(Window window, ContentControl surface, Func<TextInstallation?> installation,
        Action<CloseRequest> confirm)
    {
        Dispatcher = window.DispatcherQueue;
        RequireThread();
        this.window = window;
        appWindow = window.AppWindow;
        this.surface = surface;
        this.installation = installation;
        this.confirm = confirm;
        root = surface.XamlRoot ?? throw new InvalidOperationException("正文容器尚未加载");
        RequireWindow();
        root.Changed += OnChanged;
        appWindow.Closing += OnClosing;
        window.Closed += OnClosed;
    }

    private void RequireThread()
    {
        if (!Dispatcher.HasThreadAccess) throw new InvalidOperationException("需要所属窗口的 UI 线程");
    }

    private bool OwnsWindow => !disposed && window.Content?.XamlRoot == root &&
        surface.XamlRoot == root && ReferenceEquals(surface.Content, content);

    private void RequireWindow()
    {
        RequireThread();
        ObjectDisposedException.ThrowIf(disposed, this);
        if (!OwnsWindow)
            throw new InvalidOperationException("窗口或正文容器已更换");
    }

    public (double Width, double Height, double Scale, bool Visible) Geometry()
    {
        RequireWindow();
        return (root.Size.Width, root.Size.Height, root.RasterizationScale, root.IsHostVisible);
    }

    private void OnChanged(XamlRoot sender, XamlRootChangedEventArgs args)
    {
        if (disposed || sender != root) return;
        if (!OwnsWindow) { Detach(); return; }
        GeometryChanged?.Invoke();
    }

    public void MountTexts(ReadOnlySpan<byte> manifest, ReadOnlySpan<byte> page) =>
        Mount(manifest, page, false);

    public void MountInput(ReadOnlySpan<byte> manifest, ReadOnlySpan<byte> page) =>
        Mount(manifest, page, true);

    private void Mount(ReadOnlySpan<byte> manifest, ReadOnlySpan<byte> page, bool editable)
    {
        RequireWindow();
        if (mounting || input != null) throw new InvalidOperationException("当前展示尚未结束");
        mounting = true;
        withdrawn = false;
        try
        {
            TextInstallation? Current()
            {
                var current = installation();
                RequireWindow();
                return withdrawn || gate.Dirty ? null : current;
            }
            var approved = Current() ?? throw new InvalidOperationException("当前不能切换正文");
            var column = new StackPanel();
            InputView? editor = null;
            if (editable)
            {
                var binding = TextReader.ReadInput(manifest, page, approved);
                editor = new InputView(this, column, approved, binding);
            }
            else
            {
                foreach (var label in TextReader.Read(manifest, page, approved, Current))
                {
                    var view = new TextBlock { Text = label.Text, TextWrapping = TextWrapping.Wrap };
                    AutomationProperties.SetAutomationId(view, label.Reference.ToString(System.Globalization.CultureInfo.InvariantCulture));
                    column.Children.Add(view);
                }
            }
            var next = new ScrollViewer { Content = column };
            if (Current() != approved) throw new InvalidOperationException("原安装已失效");
            input = editor;
            content = next;
            try
            {
                editor?.Start();
                surface.Content = next;
                if (Current() != approved || content != next) throw new InvalidOperationException("挂载失效");
            }
            catch
            {
                Detach();
                throw;
            }
        }
        finally
        {
            mounting = false;
        }
    }

    public void WithdrawTexts()
    {
        RequireThread();
        Detach();
    }

    private void Detach()
    {
        withdrawn = true;
        var previous = content;
        content = null;
        if (input is { } editor)
        {
            input = null;
            gate.InputChanged(false);
            editor.Stop();
        }
        if (previous != null && ReferenceEquals(surface.Content, previous)) surface.Content = null;
    }

    public Edit Changed()
    {
        RequireWindow();
        closing = false;
        return gate.Changed();
    }

    public bool Saved(Edit original)
    {
        RequireWindow();
        return gate.Saved(original);
    }

    private void OnClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (disposed || args.Cancel || closing || !gate.Dirty) return;
        args.Cancel = true;
        var request = gate.Begin();
        if (request == null) return;
        CloseError = null;
        try
        {
            RequireWindow();
            confirm(request);
        }
        catch (Exception error)
        {
            gate.Resolve(request);
            CloseError = error;
        }
    }

    /// <summary>在原窗口的确认面板结束后调用。失败或取消均传 false。</summary>
    public void ResolveClose(CloseRequest request, bool discard)
    {
        RequireThread();
        if (disposed || !gate.Resolve(request) || !discard) return;
        RequireWindow();
        closing = true;
        try { window.Close(); }
        finally { closing = false; }
    }

    private void OnClosed(object sender, WindowEventArgs args) => Dispose();

    public void Dispose()
    {
        RequireThread();
        if (disposed) return;
        disposed = true;
        window.Closed -= OnClosed;
        appWindow.Closing -= OnClosing;
        root.Changed -= OnChanged;
        GeometryChanged = null;
        Detach();
    }
}
