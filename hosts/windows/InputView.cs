using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace NowUI.Windows;

public sealed partial class WindowHost
{
    private sealed class InputView
    {
        private readonly WindowHost host;
        private readonly StackPanel column;
        private readonly TextInstallation approved;
        private readonly TextBox editor = new() { AcceptsReturn = false, IsEnabled = false };
        private readonly TextBlock echo = new() { TextWrapping = TextWrapping.Wrap };
        private string? candidate;
        private bool checking;

        internal InputView(WindowHost host, StackPanel column, TextInstallation approved, InputBinding binding)
        {
            this.host = host;
            this.column = column;
            this.approved = approved;
            AutomationProperties.SetAutomationId(editor, binding.Input.ToString(CultureInfo.InvariantCulture));
            AutomationProperties.SetName(editor, binding.Name);
            AutomationProperties.SetAutomationId(echo, binding.Echo.ToString(CultureInfo.InvariantCulture));
            column.Children.Add(editor);
            column.Children.Add(echo);
        }

        internal void Start()
        {
            column.Loaded += Loaded;
            column.Unloaded += Unloaded;
        }

        private bool Attached => host.input == this && host.OwnsWindow &&
            ReferenceEquals(host.content?.Content, column) && ReferenceEquals(editor.Parent, column) &&
            ReferenceEquals(echo.Parent, column) &&
            editor.XamlRoot == host.root && echo.XamlRoot == host.root;

        private bool Current() => Attached && host.installation() == approved && Attached;

        private void Unloaded(object sender, RoutedEventArgs args) => Detach();

        private void Detach()
        {
            if (host.input == this) host.Detach();
        }

        private void Loaded(object sender, RoutedEventArgs args)
        {
            if (host.input != this) return;
            column.Loaded -= Loaded;
            if (!string.IsNullOrEmpty(editor.Text)) { Detach(); return; }
            editor.TextCompositionStarted += Started;
            editor.BeforeTextChanging += Before;
            editor.TextChanging += Changing;
            Refresh(null, loading: true);
        }

        private void Started(TextBox sender, TextCompositionStartedEventArgs args)
        {
            candidate = null;
            if (host.input == this) Refresh(null);
        }

        // WinUI 组字期间也会发 TextChanging。只有结束后的同步 BeforeTextChanging
        // 和紧随的 TextChanging 同值，才可回显。结束通知本身可能异步到达。
        private void Before(TextBox sender, TextBoxBeforeTextChangingEventArgs args)
        {
            if (host.input == this) candidate = args.Cancel ? null : args.NewText;
        }

        private void Changing(TextBox sender, TextBoxTextChangingEventArgs args)
        {
            var value = candidate;
            candidate = null;
            if (host.input == this) Refresh(value);
        }

        private void Refresh(string? value, bool loading = false)
        {
            host.RequireThread();
            if (checking) { host.Detach(); return; }
            checking = true;
            try
            {
                if (!loading)
                {
                    host.closing = false;
                    // 只有确认回到初始空串，才解除本页的关闭保护。
                    host.gate.InputChanged(value != "" || editor.Text != "");
                }
                if (!Current()) { Detach(); return; }
                if (loading) editor.IsEnabled = true;
                else
                {
                    if (value == null || value != editor.Text || value == echo.Text || !Complete(value)) return;
                    echo.Text = value;
                }
                if (!Current()) Detach();
            }
            catch
            {
                Detach();
                throw;
            }
            finally { checking = false; }
        }

        private static bool Complete(string text)
        {
            for (int i = 0; i < text.Length; i++)
            {
                if (!char.IsSurrogate(text[i])) continue;
                if (!char.IsSurrogatePair(text, i)) return false;
                i++;
            }
            return true;
        }

        internal void Stop()
        {
            column.Loaded -= Loaded;
            column.Unloaded -= Unloaded;
            editor.TextCompositionStarted -= Started;
            editor.BeforeTextChanging -= Before;
            editor.TextChanging -= Changing;
            candidate = null;
            editor.IsEnabled = false;
            editor.Text = "";
            echo.Text = "";
        }
    }
}
