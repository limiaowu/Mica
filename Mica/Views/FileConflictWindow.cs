using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Mica.Services;

namespace Mica.Views;

// 比较窗口只接收只读快照和导航命令，不挂主编辑器的保存路由。
public sealed class FileConflictWindow : Window
{
    private DocumentSessionService.Conflict _conflict;
    private readonly WebView2 _web = new();
    private readonly Grid _root = new();
    private readonly TextBlock _status = new() { Text = "正在加载对比", TextWrapping = TextWrapping.Wrap };
    private readonly CoreWebView2Environment _environment;
    private readonly Func<DocumentSessionService.Conflict, bool, Task<bool>> _resolve;
    private readonly Func<Task<DocumentSessionService.Conflict?>> _refresh;
    private readonly Func<DocumentSessionService.Conflict, Task> _saveCopy;
    private readonly List<Button> _actions = [];
    private bool _closed, _ready, _started;
    private bool _swapped;
    private Exception? _initializationError;

    public FileConflictWindow(DocumentSessionService.Conflict conflict, CoreWebView2Environment environment,
        ElementTheme theme, Func<DocumentSessionService.Conflict, bool, Task<bool>> resolve,
        Func<Task<DocumentSessionService.Conflict?>> refresh, Func<DocumentSessionService.Conflict, Task> saveCopy)
    {
        _conflict = conflict; _environment = environment; _resolve = resolve; _refresh = refresh; _saveCopy = saveCopy;
        Title = "比较文件 — " + System.IO.Path.GetFileName(conflict.Path);
        var iconPath = System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "mica.ico");
        if (System.IO.File.Exists(iconPath)) AppWindow.SetIcon(iconPath);
        SystemBackdrop = new MicaBackdrop();
        _root.RequestedTheme = theme;
        _root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        Content = _root;
        var header = new StackPanel { Spacing = 8, Margin = new Thickness(16, 12, 16, 12) };
        header.Children.Add(new TextBlock { Text = conflict.Path, IsTextSelectionEnabled = true, TextWrapping = TextWrapping.Wrap,
            Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"] });
        _root.Children.Add(header);
        var toolbar = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        Add(toolbar, "上一个差异", () => { Send("previous"); return Task.CompletedTask; }, "\uE70E");
        Add(toolbar, "下一个差异", () => { Send("next"); return Task.CompletedTask; }, "\uE70D");
        Add(toolbar, "刷新比较", RefreshAsync, "\uE72C");
        Add(toolbar, "展开相同内容", () => { Send("expand"); return Task.CompletedTask; }, "\uE740");
        Add(toolbar, "收起相同内容", () => { Send("collapse"); return Task.CompletedTask; }, "\uE73F");
        header.Children.Add(new ScrollViewer { Content = toolbar, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollMode = ScrollMode.Enabled });
        var labels = new Grid { ColumnDefinitions = { new ColumnDefinition(), new ColumnDefinition() }, Margin = new Thickness(20, 4, 20, 10) };
        labels.Children.Add(new TextBlock { Text = "Mica 当前内容（只读）", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold });
        var diskLabel = new TextBlock { Text = "磁盘内容（只读）", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold };
        Add(toolbar, "交换两边文档", () =>
        {
            _swapped = !_swapped;
            ((TextBlock)labels.Children[0]).Text = _swapped ? "磁盘内容（只读）" : "Mica 当前内容（只读）";
            diskLabel.Text = _swapped ? "Mica 当前内容（只读）" : "磁盘内容（只读）";
            Send("swap"); return Task.CompletedTask;
        }, "\uE8AB");
        Grid.SetColumn(diskLabel, 1); labels.Children.Add(diskLabel); Grid.SetRow(labels, 1); _root.Children.Add(labels);
        _web.Margin = new Thickness(16, 0, 16, 0);
        Grid.SetRow(_web, 2); _root.Children.Add(_web);
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        Add(buttons, "从磁盘覆盖", () => ResolveAsync(true));
        Add(buttons, "保留当前内容", () => ResolveAsync(false));
        Add(buttons, "另存当前内容", () => _saveCopy(_conflict));
        var cancel = new Button { Content = "取消" }; cancel.Click += (_, _) => Close(); buttons.Children.Add(cancel);
        // 导航工具与内容处理用竖线和留白分组，保持单行。
        toolbar.Children.Add(new Border { Width = 1, Height = 24, Margin = new Thickness(8, 0, 8, 0),
            Background = (Brush)Application.Current.Resources["DividerStrokeColorDefaultBrush"] });
        toolbar.Children.Add(buttons);
        _status.HorizontalAlignment = HorizontalAlignment.Center;
        _status.TextAlignment = TextAlignment.Center;
        _status.FontSize = 12;
        _status.Margin = new Thickness(16, 8, 16, 8);
        Grid.SetRow(_status, 3); _root.Children.Add(_status);
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1200, 800));
        _web.CoreWebView2Initialized += (_, args) => _initializationError = args.Exception;
        _root.Loaded += Initialize;
        Closed += (_, _) => { _closed = true; _web.Close(); };
    }

    private void Add(StackPanel panel, string text, Func<Task> action, string? glyph = null)
    {
        var button = new Button { Content = text, IsEnabled = false };
        if (glyph is not null)
        {
            button.Content = new FontIcon { Glyph = glyph, FontSize = 16 };
            button.Width = 36; button.Height = 32; button.Padding = new Thickness(0);
            ToolTipService.SetToolTip(button, text);
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, text);
        }
        _actions.Add(button); panel.Children.Add(button);
        button.Click += async (_, _) =>
        {
            SetEnabled(false);
            try { await action(); }
            catch (Exception ex) { if (!_closed) _status.Text = ex.Message; }
            finally { if (!_closed) SetEnabled(_ready); }
        };
    }
    public void UpdateSnapshot(DocumentSessionService.Conflict latest)
    {
        if (_closed || !string.Equals(latest.Path, _conflict.Path, StringComparison.OrdinalIgnoreCase) || latest == _conflict) return;
        _conflict = latest;
        SendSnapshot();
    }

    private void SetEnabled(bool value) { foreach (var b in _actions) b.IsEnabled = value; }
    private void Send(string action)
    {
        if (!_ready || _closed) return;
        _web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { action }));
    }
    private void SendSnapshot()
    {
        if (!_ready || _closed) return;
        _web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new
        { action = "load", local = _conflict.Local, disk = _conflict.Disk ?? "", dark = _root.ActualTheme == ElementTheme.Dark,
            fontFamily = App.Services.GetRequiredService<SettingsService>().EditorFontFamily,
            fontSize = App.Services.GetRequiredService<SettingsService>().EditorFontSize }));
        _status.Text = _conflict.Disk is null ? "磁盘文件已删除或移动，请另存当前内容。" : "正在计算差异";
    }
    private async Task RefreshAsync()
    {
        var latest = await _refresh();
        if (_closed) return;
        if (latest is null) { _status.Text = "此冲突已经处理或原标签已关闭，请关闭比较窗口。"; return; }
        _conflict = latest; SendSnapshot();
    }
    private async Task ResolveAsync(bool disk)
    {
        if (await _resolve(_conflict, disk)) { if (!_closed) Close(); }
        else if (!_closed) _status.Text = "内容已再次变化或原标签已关闭。请先刷新比较，再选择要保留的版本。";
    }
    private async void Initialize(object sender, RoutedEventArgs args)
    {
        if (_started || _closed) return;
        _started = true;
        try
        {
            await _web.EnsureCoreWebView2Async(_environment);
            if (_closed) return;
            if (_initializationError is { } error) throw error;
            var core = _web.CoreWebView2 ?? throw new IOException("未能初始化比较页面。");
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.SetVirtualHostNameToFolderMapping("editor.mica.local", System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "Editor"), CoreWebView2HostResourceAccessKind.Allow);
            core.NavigationStarting += (_, e) => { if (e.Uri != "https://editor.mica.local/compare.html" || _ready) e.Cancel = true; };
            core.NewWindowRequested += (_, e) => e.Handled = true;
            core.WebMessageReceived += (_, e) =>
            {
                if (_closed || e.Source != "https://editor.mica.local/compare.html") return;
                try
                {
                    using var message = JsonDocument.Parse(e.WebMessageAsJson);
                    var action = message.RootElement.GetProperty("action").GetString();
                    if (action == "ready") { _ready = true; SetEnabled(true); SendSnapshot(); }
                    else if (action == "summary" && _conflict.Disk is not null)
                        _status.Text = $"{message.RootElement.GetProperty("count").GetInt32()} 处差异 · 绿色新增 / 红色删除 / 黄色修改 · 双栏只读";
                    else if (action == "error") _status.Text = message.RootElement.GetProperty("message").GetString();
                }
                catch (JsonException) { }
            };
            core.ProcessFailed += (_, _) => { _ready = false; SetEnabled(false); _status.Text = "比较页面异常，请关闭后重试。"; };
            core.NavigationCompleted += (_, e) => { if (!e.IsSuccess) _status.Text = "比较页面加载失败，请关闭后重试。"; };
            _web.Source = new Uri("https://editor.mica.local/compare.html");
        }
        catch (Exception ex) { if (!_closed) _status.Text = $"比较页面加载失败：{ex.Message}"; }
    }
}
