using System.Collections.ObjectModel;
using System.Net.Http;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Mica.Services;
using Windows.Storage.Pickers;

namespace Mica.Views;

// 主窗口内的原生可拖动面板负责选择、预检与进度；独立 WebView 只承担转换，不接保存路由。
public sealed class ExportPanel : UserControl
{
    private readonly SettingsService _settings;
    private readonly CoreWebView2Environment _environment;
    private Exception? _initializationError;
    private readonly Func<IReadOnlyList<string>, Task<Dictionary<string, string>>> _capture;
    private readonly ObservableCollection<string> _sources = [];
    private readonly WebView2 _web = new() { Width = 794, Height = 1123, Opacity = 0, IsHitTestVisible = false };
    private readonly ComboBox _format = new() { Header = "导出格式", ItemsSource = new[] { "Markdown", "HTML", "PDF", "Word" }, SelectedIndex = 0, Width = 180 };
    private readonly ComboBox _layout = new() { Header = "图片目录", ItemsSource = new[] { "每篇笔记独立 .assets", ".mica 统一管理" }, SelectedIndex = 0, Width = 220 };
    private readonly CheckBox _extract = new() { Content = "抽出 base64 图片", IsChecked = true };
    private readonly TextBlock _status = new() { Text = "添加来源后预检。只修改导出副本。", TextWrapping = TextWrapping.Wrap };
    private readonly ExportReportView _report = new();
    private readonly CheckBox _openAfter = new() { Content = "导出完成后打开" };
    private readonly Flyout _helpFlyout = new();
    private readonly Button _prepare = new() { Content = "预检导出" };
    private readonly Button _save = new() { Content = "选择位置并导出", IsEnabled = false };
    private readonly ProgressBar _progress = new() { IsIndeterminate = false, Height = 3, Visibility = Visibility.Collapsed };
    private readonly StackPanel _options = new() { Spacing = 12 };
    private readonly ContentControl _optionsHost = new();
    private readonly Dictionary<int, TaskCompletionSource<JsonElement>> _requests = [];
    private readonly TaskCompletionSource _ready = new();
    private readonly CancellationTokenSource _cancel = new();
    private readonly string _temp = Path.Combine(Path.GetTempPath(), "MicaExport", Guid.NewGuid().ToString("N"));
    private ExportService.Plan? _plan;
    private ExportService.Note? _note;
    private string _formatName = "Markdown", _assets = "", _outputPath = "";
    private int _nextId;
    private bool _busy, _closed, _initialized;
    private readonly bool _quick;
    private readonly List<string> _warnings = [];
    private readonly HashSet<string> _writtenAssets = new(StringComparer.OrdinalIgnoreCase);
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(20) };

    public event EventHandler? Closed;
    private readonly Window _owner;
    private readonly Grid _overlay = new();
    private readonly Border _card = new();
    private readonly TranslateTransform _drag = new();
    private readonly Button _info = new() { Content = new FontIcon { Glyph = "\uE946", FontSize = 18 } };
    private readonly Flyout _infoFlyout = new();
    private readonly Grid _host;

    public ExportPanel(SettingsService settings, IEnumerable<string> sources,
        Func<IReadOnlyList<string>, Task<Dictionary<string, string>>> capture, CoreWebView2Environment environment,
        Window owner, IEnumerable<string> knownPaths, string? quickFormat = null)
    {
        _settings = settings; _capture = capture; _environment = environment; _owner = owner; _host = (Grid)owner.Content;
        _quick = quickFormat is not null;
        _web.CoreWebView2Initialized += (_, args) => _initializationError = args.Exception;
        foreach (var path in sources.Select(Path.GetFullPath).Distinct(StringComparer.OrdinalIgnoreCase)) _sources.Add(path);
        if (quickFormat is not null) _format.SelectedItem = quickFormat;
        HorizontalAlignment = HorizontalAlignment.Stretch; VerticalAlignment = VerticalAlignment.Stretch;
        _overlay.Background = new SolidColorBrush(Windows.UI.Color.FromArgb(70, 0, 0, 0));
        _overlay.Children.Add(_web);
        _card.Background = (Brush)Application.Current.Resources["SolidBackgroundFillColorBaseBrush"];
        _card.BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"];
        _card.BorderThickness = new Thickness(1); _card.CornerRadius = new CornerRadius(12);
        _card.HorizontalAlignment = HorizontalAlignment.Center; _card.VerticalAlignment = VerticalAlignment.Center;
        _card.RenderTransform = _drag;
        // 标题、内容与底栏分别布局，进度条不再覆盖操作按钮。
        var content = new Grid { Padding = new Thickness(20, 16, 20, 16), RowSpacing = 8 };
        content.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        content.RowDefinitions.Add(new RowDefinition { Height = _quick ? GridLength.Auto : new GridLength(1, GridUnitType.Star) });
        content.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        content.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        content.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var title = new Grid { Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent), MinHeight = 36,
            ManipulationMode = Microsoft.UI.Xaml.Input.ManipulationModes.TranslateX | Microsoft.UI.Xaml.Input.ManipulationModes.TranslateY };
        var titleText = new StackPanel { Spacing = 4 };
        titleText.Children.Add(new TextBlock { Text = _quick ? $"导出为 {quickFormat}" : "导出笔记", FontSize = 22, FontWeight = Microsoft.UI.Text.FontWeights.SemiBold });
        titleText.Children.Add(new TextBlock { Text = _quick ? Path.GetFileName(_sources.FirstOrDefault() ?? "") : "勾选笔记本、文件夹或文档，导出时保留目录层级。", TextWrapping = TextWrapping.Wrap,
            Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"] });
        title.ColumnDefinitions.Add(new ColumnDefinition());
        title.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        title.Children.Add(titleText);
        var titleActions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Top };
        var help = new Button { Content = new FontIcon { Glyph = "\uE897", FontSize = 16 }, Width = 30, Height = 30, Padding = new Thickness(0) };
        var close = new Button { Content = new FontIcon { Glyph = "\uE711", FontSize = 14 }, Width = 30, Height = 30, Padding = new Thickness(0) };
        ToolTipService.SetToolTip(help, "导出说明"); ToolTipService.SetToolTip(close, "关闭");
        close.Click += (_, _) => Close();
        var helpText = new TextBlock { TextWrapping = TextWrapping.Wrap, Text = "导出只修改副本，原始笔记保持不变。\n\n带裁剪、翻转、圆角或边框的图片将转成 PNG 保留外观，副本不保留原图裁剪范围。\n\nHTML 和 Word 中的 GIF 保留动画，忽略上述外观效果。\n\n单个 HTML、PDF 或 Word 文件可直接打开；Markdown 打包与批量导出打开最顶层文件夹。" };
        _helpFlyout.Content = new ScrollViewer { Content = helpText, Width = 280, MaxHeight = 320, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollMode = ScrollMode.Disabled };
        help.Flyout = _helpFlyout;
        titleActions.Children.Add(help); titleActions.Children.Add(close); Grid.SetColumn(titleActions, 1); title.Children.Add(titleActions);
        ToolTipService.SetToolTip(title, "拖动标题可移动导出面板");
        title.ManipulationDelta += (_, args) => {
            _drag.X += args.Delta.Translation.X; _drag.Y += args.Delta.Translation.Y; ClampPosition(); args.Handled = true;
        };
        content.Children.Add(title);
        var selection = new ExportSourcePicker(settings, knownPaths, _sources);
        selection.Changed += Invalidate;
        _optionsHost.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        _optionsHost.VerticalContentAlignment = VerticalAlignment.Stretch;
        _optionsHost.Content = selection; Grid.SetRow(_optionsHost, 1); content.Children.Add(_optionsHost);
        var formats = new Grid { ColumnSpacing = 12 };
        formats.ColumnDefinitions.Add(new ColumnDefinition());
        formats.ColumnDefinitions.Add(new ColumnDefinition());
        _format.Width = 130; _layout.Width = 190;
        _format.HorizontalAlignment = HorizontalAlignment.Left; _layout.HorizontalAlignment = HorizontalAlignment.Left;
        formats.Children.Add(_format); Grid.SetColumn(_layout, 1); formats.Children.Add(_layout);
        _options.Children.Add(formats);
        // 普通导出将两个开关并排；快速导出没有格式区，仍在底栏提供打开选项。
        // 两行使用相同的等宽列和列间距，标题、下拉框与开关共用对齐线。
        var switches = new Grid { ColumnSpacing = 12 };
        switches.ColumnDefinitions.Add(new ColumnDefinition());
        switches.ColumnDefinitions.Add(new ColumnDefinition());
        switches.Children.Add(_extract);
        if (!_quick) { Grid.SetColumn(_openAfter, 1); switches.Children.Add(_openAfter); }
        _options.Children.Add(switches);
        Grid.SetRow(_options, 2); content.Children.Add(_options);
        var footer = new Grid { RowSpacing = 8 };
        footer.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        footer.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var line = new Grid { ColumnSpacing = 10, MinHeight = 36 };
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); line.ColumnDefinitions.Add(new ColumnDefinition());
        _info.Width = 32; _info.Height = 32; _info.Padding = new Thickness(0); _info.VerticalAlignment = VerticalAlignment.Center;
        _status.VerticalAlignment = VerticalAlignment.Center;
        line.Children.Add(_info); Grid.SetColumn(_status, 1); line.Children.Add(_status); footer.Children.Add(line);
        _status.Text = "准备就绪后选择导出位置。";

        var details = new StackPanel { Spacing = 12 };

        details.Children.Add(_report);
        var detailScroll = new ScrollViewer { Content = details, Width = 320, MaxHeight = 400,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollMode = ScrollMode.Disabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        // 默认 FlyoutPresenter 的最大宽度可能小于内容，必须同步约束。
        var detailStyle = new Style(typeof(FlyoutPresenter));
        detailStyle.Setters.Add(new Setter(FrameworkElement.MaxWidthProperty, 360d));
        detailStyle.Setters.Add(new Setter(Control.CornerRadiusProperty, new CornerRadius(12)));
        detailStyle.Setters.Add(new Setter(ScrollViewer.HorizontalScrollBarVisibilityProperty, ScrollBarVisibility.Disabled));
        _infoFlyout.FlyoutPresenterStyle = detailStyle; _helpFlyout.FlyoutPresenterStyle = detailStyle;
        _infoFlyout.Content = detailScroll; _info.Flyout = _infoFlyout;
        ToolTipService.SetToolTip(_info, "查看统计、警告与输出详情");
        _info.PointerEntered += (_, _) => { if (!_infoFlyout.IsOpen) _infoFlyout.ShowAt(_info); };
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
        _prepare.Content = "统计详情"; _save.Content = "导出"; _save.IsEnabled = _sources.Count > 0;
        _save.MinWidth = 96; _save.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        buttons.Children.Add(_prepare); buttons.Children.Add(_save);
        var bottom = new Grid { ColumnSpacing = 8 };
        bottom.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        bottom.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        if (_quick) bottom.Children.Add(_openAfter);
        Grid.SetRow(buttons, 1); bottom.Children.Add(buttons);
        Grid.SetRow(bottom, 1); footer.Children.Add(bottom); Grid.SetRow(footer, 3); content.Children.Add(footer);
        Grid.SetRow(_progress, 4); content.Children.Add(_progress);
        if (_quick) { _optionsHost.Visibility = Visibility.Collapsed; _options.Visibility = Visibility.Collapsed; }
        _card.Child = content; _overlay.Children.Add(_card); Content = _overlay;
        _prepare.Click += async (_, _) => { if (_plan is null) await PrepareAsync(); if (!_closed) _infoFlyout.ShowAt(_prepare); };
        _save.Click += async (_, _) => { if (_plan is null) await PrepareAsync(); if (_plan is not null && _save.IsEnabled) await SaveAsync(); };
        SetOptionsEnabled(true);
        _format.SelectionChanged += (_, _) => { SetOptionsEnabled(!_busy); Invalidate(); }; _layout.SelectionChanged += (_, _) => Invalidate();
        _extract.Checked += (_, _) => Invalidate(); _extract.Unchecked += (_, _) => Invalidate();
        SizeChanged += (_, _) => {
            _card.Width = Math.Max(1, Math.Min(_quick ? 350 : 480, ActualWidth - 32));
            _card.Height = _quick ? double.NaN : Math.Max(1, Math.Min(540, ActualHeight - 32));
            _card.MaxHeight = Math.Max(1, ActualHeight - 32);
            detailScroll.Width = Math.Max(80, Math.Min(320, ActualWidth - 96));
            detailScroll.MaxHeight = Math.Max(80, Math.Min(400, ActualHeight - 120)); ClampPosition();
        };
        _web.Loaded += async (_, _) => {
            if (_initialized) return; _initialized = true;
            try { await InitializeAsync(); if (_quick) await PrepareAsync(); }
            catch (Exception ex) {
                Serilog.Log.Warning(ex, "导出 WebView 初始化失败");
                if (!_closed) { _status.Text = "导出初始化失败，请查看信息"; _report.ShowMessage("初始化失败", "导出组件未能启动，请关闭面板后重试。详细原因已记录到日志。"); _prepare.IsEnabled = false; _save.IsEnabled = false; }
            }
        };
    }
    private static string FriendlyError(Exception error) => error switch
    {
        UnauthorizedAccessException => "无法访问文件或目标目录，请检查权限后重试。原始笔记未修改。",
        FileNotFoundException => "需要的文件已移动或删除，请检查笔记和图片的位置后重试。",
        IOException => "无法读取或写入导出文件，请检查文件是否被占用、目标目录是否可用。详细原因已记录到日志。",
        _ => "文档转换未完成，请检查图片和复杂 HTML 内容后重试。详细原因已记录到日志，原始笔记未修改。"
    };
    private void ClampPosition()
    {
        var x = Math.Max(0, (ActualWidth - _card.Width) / 2 - 8); var y = Math.Max(0, (ActualHeight - _card.ActualHeight) / 2 - 8);
        _drag.X = Math.Clamp(_drag.X, -x, x); _drag.Y = Math.Clamp(_drag.Y, -y, y);
    }
    public void Activate()
    {
        if (!_host.Children.Contains(this)) { Grid.SetRowSpan(this, 100); _host.Children.Add(this); }
        _save.Focus(FocusState.Programmatic);
    }
    public void Close()
    {
        if (_closed) return;
        _closed = true; _cancel.Cancel(); _ready.TrySetCanceled(); _infoFlyout.Hide(); _helpFlyout.Hide();
        foreach (var pending in _requests.Values) pending.TrySetCanceled(); _requests.Clear();
        _web.Close(); Cleanup(); _host.Children.Remove(this); Closed?.Invoke(this, EventArgs.Empty);
    }
    private void AddButton(StackPanel parent, string label, Func<Task> action)
    {
        var button = new Button { Content = label }; button.Click += async (_, _) => {
            try { await action(); } catch (Exception ex) { if (!_closed) _status.Text = ex.Message; Serilog.Log.Warning(ex, "导出窗口操作失败"); }
        }; parent.Children.Add(button);
    }
    private void InitPicker(object picker) => WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(_owner));
    private async Task<string?> PickFolderAsync()
    {
        var picker = new FolderPicker(); InitPicker(picker); picker.FileTypeFilter.Add("*"); return (await picker.PickSingleFolderAsync())?.Path;
    }
    private void AddSource(string path) { if (!_sources.Contains(path, StringComparer.OrdinalIgnoreCase)) _sources.Add(path); Invalidate(); }
    private void Invalidate() { _save.IsEnabled = !_busy && _sources.Count > 0; _prepare.IsEnabled = !_busy && _sources.Count > 0; _plan = null; _report.ShowMessage("待重新统计", "选择或格式已更新，点击统计详情重新检查。"); _status.Text = "选择已更新，导出时将重新统计。"; }
    private void SetOptionsEnabled(bool enabled)
    {
        _optionsHost.IsEnabled = enabled; _format.IsEnabled = enabled;
        // 格式切换只改变可用状态，保留两列布局；预检结束后也遵循同一规则。
        var markdown = (string)_format.SelectedItem == "Markdown";
        _layout.IsEnabled = enabled && markdown; _extract.IsEnabled = enabled && markdown;
    }
    private void Cleanup()
    {
        try { if (ExportService.Under(_temp, Path.Combine(Path.GetTempPath(), "MicaExport")) && Directory.Exists(_temp)) Directory.Delete(_temp, true); }
        catch (IOException) { /* 关闭时正在落盘，由操作的 finally 再清理。 */ }
    }
    private async Task InitializeAsync()
    {
        // 与主编辑器共享已创建的环境，避免默认环境与同一用户数据目录的配置不一致。
        await _web.EnsureCoreWebView2Async(_environment);
        if (_closed) return;
        if (_initializationError is { } failure)
            throw new InvalidOperationException($"WebView2 初始化失败（0x{failure.HResult:X8}）：{failure.Message}", failure);
        var core = _web.CoreWebView2
            ?? throw new InvalidOperationException("WebView2 初始化结束，但未创建浏览器核心。");
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.SetVirtualHostNameToFolderMapping("editor.mica.local", Path.Combine(AppContext.BaseDirectory, "Assets", "Editor"), CoreWebView2HostResourceAccessKind.Allow);
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.NavigationStarting += (_, e) => { if (e.Uri != "https://editor.mica.local/export.html") e.Cancel = true; };
        core.WebMessageReceived += OnMessage;
        core.ProcessFailed += (_, _) => { _ready.TrySetException(new IOException("导出浏览器进程退出")); foreach (var pending in _requests.Values) pending.TrySetException(new IOException("导出浏览器进程退出")); };
        _web.Source = new Uri("https://editor.mica.local/export.html");
        await _ready.Task.WaitAsync(TimeSpan.FromSeconds(60), _cancel.Token);
    }
    private async void OnMessage(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_closed || args.Source != "https://editor.mica.local/export.html") return;
        try
        {
            using var json = JsonDocument.Parse(args.WebMessageAsJson); var message = json.RootElement;
            if (!message.TryGetProperty("method", out var method))
            {
                if (message.TryGetProperty("id", out var responseId) && _requests.Remove(responseId.GetInt32(), out var pending))
                {
                    if (message.TryGetProperty("error", out var error)) pending.TrySetException(new IOException(error.GetProperty("message").GetString()));
                    else pending.TrySetResult(message.GetProperty("result").Clone());
                }
                return;
            }
            if (method.GetString() == "export.ready") { _ready.TrySetResult(); return; }
            if (method.GetString() == "export.failed") { _ready.TrySetException(new IOException(message.GetProperty("params").GetProperty("message").GetString())); return; }
            if (!message.TryGetProperty("id", out var requestId)) return;
            var id = requestId.GetInt32();
            try
            {
                var p = message.GetProperty("params");
                object result = method.GetString() switch
                {
                    "export.image" => await ReadImageAsync(p.GetProperty("src").GetString()!, p.TryGetProperty("output", out var output) && output.GetBoolean()),
                    "export.asset" => await WriteAssetAsync(p.GetProperty("data").GetString()!),
                    "export.link" => RewriteLink(p.GetProperty("url").GetString()!),
                    _ => throw new IOException("导出页面不支持此消息。")
                };
                if (!_closed) sender.PostWebMessageAsJson(JsonSerializer.Serialize(new { jsonrpc = "2.0", id, result }));
            }
            catch (Exception ex) { if (!_closed) sender.PostWebMessageAsJson(JsonSerializer.Serialize(new { jsonrpc = "2.0", id, error = new { code = -32000, message = ex.Message } })); }
        }
        catch (Exception ex) { Serilog.Log.Warning(ex, "处理导出消息失败"); }
    }
    private async Task<string> ReadImageAsync(string src, bool output)
    {
        if (_note is null) throw new IOException("没有活动导出文档。");
        byte[] data; string extension;
        if (Uri.TryCreate(src, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https")
        {
            using var response = await Http.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, _cancel.Token); response.EnsureSuccessStatusCode();
            if (response.Content.Headers.ContentLength > 40 * 1024 * 1024) throw new IOException("网络图片超过 40 MB。");
            using var stream = await response.Content.ReadAsStreamAsync(_cancel.Token); using var buffer = new MemoryStream();
            var block = new byte[65536]; int read;
            while ((read = await stream.ReadAsync(block, _cancel.Token)) != 0) { if (buffer.Length + read > 40 * 1024 * 1024) throw new IOException("网络图片超过 40 MB。"); await buffer.WriteAsync(block.AsMemory(0, read), _cancel.Token); }
            data = buffer.ToArray();
            var mime = response.Content.Headers.ContentType?.MediaType;
            if (mime?.StartsWith("image/") != true) throw new IOException("链接没有返回图片。");
            return $"data:{mime};base64,{Convert.ToBase64String(data)}";
        }
        if (uri?.IsFile == true) src = uri.LocalPath;
        src = System.Net.WebUtility.HtmlDecode(Uri.UnescapeDataString(src));
        var path = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(output ? _outputPath : _note.Source)!, src));
        if (output && !ExportService.Under(path, _temp)) throw new IOException("渲染图片不在导出目录内。");
        if (new FileInfo(path).Length > 80 * 1024 * 1024) throw new IOException("图片超过 80 MB。");
        data = await File.ReadAllBytesAsync(path, _cancel.Token); extension = Path.GetExtension(path).ToLowerInvariant();
        var type = extension switch { ".jpg" or ".jpeg" => "image/jpeg", ".svg" => "image/svg+xml", ".gif" => "image/gif", ".webp" => "image/webp", ".bmp" => "image/bmp", ".avif" => "image/avif", _ => "image/png" };
        return $"data:{type};base64,{Convert.ToBase64String(data)}";
    }
    private string RewriteLink(string url)
    {
        if (_note is null || _plan is null || url.StartsWith('#')) return url;
        if (Uri.TryCreate(url, UriKind.Absolute, out var uri) && !uri.IsFile) return url;
        var split = url.IndexOfAny(['#', '?']);
        var part = split < 0 ? url : url[..split]; var suffix = split < 0 ? "" : url[split..];
        try
        {
            var path = uri?.IsFile == true ? uri.LocalPath : Path.GetFullPath(Path.Combine(Path.GetDirectoryName(_note.Source)!, Uri.UnescapeDataString(part)));
            var target = _plan.Notes.FirstOrDefault(n => n.Source.Equals(path, StringComparison.OrdinalIgnoreCase));
            if (target is null)
            {
                if (Path.GetExtension(path).Equals(".md", StringComparison.OrdinalIgnoreCase)) _warnings.Add($"{_note.Relative}：链接目标未包含在导出中：{url}");
                return url;
            }
            var extension = _formatName switch { "HTML" => ".html", "PDF" => ".pdf", "Word" => ".docx", _ => ".md" };
            var destination = ExportService.CheckedPath(_temp, Path.ChangeExtension(target.Relative, extension));
            return string.Join('/', Path.GetRelativePath(Path.GetDirectoryName(_outputPath)!, destination).Split(Path.DirectorySeparatorChar).Select(Uri.EscapeDataString)) + suffix;
        }
        catch (ArgumentException) { return url; }
    }
    private async Task<string> WriteAssetAsync(string value)
    {
        var comma = value.IndexOf(',');
        if (comma < 0 || !value[..comma].EndsWith(";base64", StringComparison.Ordinal)) throw new IOException("图片不是有效的 base64 数据。");
        var bytes = Convert.FromBase64String(value[(comma + 1)..]);
        var mime = value[5..comma].Split(';')[0];
        var extension = mime switch { "image/png" => ".png", "image/jpeg" => ".jpg", "image/gif" => ".gif", "image/svg+xml" => ".svg", "image/webp" => ".webp", "image/bmp" => ".bmp", "image/avif" => ".avif", _ => throw new IOException("不支持的图片格式") };
        var path = Path.Combine(_assets, ExportService.Digest(bytes)[..24] + extension);
        Directory.CreateDirectory(_assets);
        if (!File.Exists(path)) await File.WriteAllBytesAsync(path, bytes, _cancel.Token);
        _writtenAssets.Add(path);
        return Path.GetRelativePath(Path.GetDirectoryName(_outputPath)!, path).Replace('\\', '/');
    }
    private async Task<JsonElement> RenderAsync(string body)
    {
        var id = ++_nextId; var pending = new TaskCompletionSource<JsonElement>(); _requests[id] = pending;
        _web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method = "export.render", @params = new { body, outputPath = _outputPath, format = _formatName, extract = _extract.IsChecked == true, fontFamily = _settings.EditorFontFamily, fontSize = _settings.EditorFontSize, indent = _settings.EditorFirstLineIndent } }));
        try { return await pending.Task.WaitAsync(TimeSpan.FromMinutes(5), _cancel.Token); }
        finally { _requests.Remove(id); }
    }
    private async Task PrepareAsync()
    {
        if (_busy || _closed) return;
        _busy = true; SetOptionsEnabled(false); _prepare.IsEnabled = false; _save.IsEnabled = false; _progress.IsIndeterminate = true; _progress.Visibility = Visibility.Visible;
        try
        {
            await _ready.Task.WaitAsync(TimeSpan.FromSeconds(60), _cancel.Token);
            _plan = ExportService.CreatePlan(_sources, _settings.Notebooks.ToList());
            if (_plan.Notes.Count == 0) throw new IOException("所选来源中没有 Markdown 笔记。");
            var bodies = await _capture(_plan.Notes.Select(n => n.Source).ToList());
            Cleanup(); Directory.CreateDirectory(_temp); _warnings.Clear(); _writtenAssets.Clear();
            _formatName = (string)_format.SelectedItem;
            var changed = 0; var references = 0; var index = 0;
            foreach (var note in _plan.Notes)
            {
                _cancel.Token.ThrowIfCancellationRequested(); _note = note;
                _status.Text = $"正在准备 {++index}/{_plan.Notes.Count}：{note.Relative}";
                var extension = _formatName switch { "HTML" => ".html", "PDF" => ".pdf", "Word" => ".docx", _ => ".md" };
                _outputPath = ExportService.CheckedPath(_temp, Path.ChangeExtension(note.Relative, extension));
                _assets = ExportService.CheckedPath(_temp, ExportService.AssetFolder(note, _layout.SelectedIndex == 1));
                Directory.CreateDirectory(Path.GetDirectoryName(_outputPath)!);
                var result = await RenderAsync(bodies[note.Source]);
                if (result.GetProperty("changed").GetBoolean()) changed++;
                references += result.GetProperty("references").GetInt32();
                foreach (var warning in result.GetProperty("warnings").EnumerateArray()) _warnings.Add($"{note.Relative}：{warning.GetString()}");
                var content = result.GetProperty("body").GetString()!;
                if (_formatName == "Word") await File.WriteAllBytesAsync(_outputPath, Convert.FromBase64String(content), _cancel.Token);
                else if (_formatName == "PDF")
                {
                    var print = _web.CoreWebView2.Environment.CreatePrintSettings(); print.ShouldPrintBackgrounds = true; print.ShouldPrintHeaderAndFooter = false;
                    if (!await _web.CoreWebView2.PrintToPdfAsync(_outputPath, print)) throw new IOException("PDF 打印失败。");
                }
                else await File.WriteAllTextAsync(_outputPath, content, _cancel.Token);
            }
            if (_formatName == "Markdown")
            {
                foreach (var cover in _plan.Covers) { var path = ExportService.CheckedPath(_temp, cover.Key); Directory.CreateDirectory(Path.GetDirectoryName(path)!); File.Copy(cover.Value, path); }
                foreach (var nb in _plan.Notebooks) Directory.CreateDirectory(ExportService.CheckedPath(_temp, nb.Relative));
                await File.WriteAllTextAsync(Path.Combine(_temp, "mica-export.json"), JsonSerializer.Serialize(new ExportService.Manifest(1, _layout.SelectedIndex == 1 ? "mica" : "note-assets", _plan.Notebooks), ExportService.Json), _cancel.Token);
            }
            var imageCount = _writtenAssets.Count;
            if (_formatName != "Markdown")
            {
                // HTML、PDF、Word 已内嵌图片，不把仅用于转换的资产目录交给用户。
                foreach (var asset in _writtenAssets) File.Delete(asset);
                foreach (var dir in Directory.EnumerateDirectories(_temp, "*", SearchOption.AllDirectories).OrderByDescending(p => p.Length).ToArray())
                    if (!Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir);
            }
            _status.Text = $"预检完成：{_plan.Notes.Count} 篇笔记，{changed} 篇副本重写引用，{references} 处图片引用，{imageCount} 个图片文件。";
            _report.ShowSummary(_plan.Notes.Count, changed, references, imageCount, _warnings);
            _save.IsEnabled = true;
            _status.Text = $"已准备 {_plan.Notes.Count} 篇笔记" + (_warnings.Count > 0 ? $"，有 {_warnings.Count} 条提示" : "，可以导出");
            _info.Content = new FontIcon { Glyph = _warnings.Count == 0 ? "\uE946" : "\uE7BA", FontSize = 18 };
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { _plan = null; if (!_closed) { _status.Text = "无法导出，请查看信息"; _report.ShowMessage("未能完成准备", FriendlyError(ex)); _info.Content = new FontIcon { Glyph = "\uE7BA", FontSize = 18 }; } Serilog.Log.Warning(ex, "导出预检失败"); }
        finally { _busy = false; if (_closed) Cleanup(); else { SetOptionsEnabled(true); _prepare.IsEnabled = true; _progress.IsIndeterminate = false; _progress.Visibility = Visibility.Collapsed; } }
    }
    private async Task SaveAsync()
    {
        if (_busy || _plan is null || _closed) return;
        _busy = true; SetOptionsEnabled(false); _save.IsEnabled = false; _prepare.IsEnabled = false;
        try
        {
            string? destination;
            if (_sources.Count == 1 && File.Exists(_sources[0]) && _plan.Notes.Count == 1 && _formatName != "Markdown")
            {
                var picker = new FileSavePicker { SuggestedFileName = Path.GetFileNameWithoutExtension(_plan.Notes[0].Source) }; InitPicker(picker);
                picker.FileTypeChoices.Add(_formatName, new[] { Path.GetExtension(_outputPath) });
                destination = (await picker.PickSaveFileAsync())?.Path;
                if (destination is null) return;
                File.Copy(_outputPath, destination, true);
            }
            else
            {
                var parent = await PickFolderAsync(); if (parent is null) return;
                if (_sources.Any(s => Directory.Exists(s) && ExportService.Under(parent, s))) throw new IOException("请选择来源目录之外的位置，避免把导出结果放回源笔记本。");
                destination = ExportService.UniqueDirectory(parent, _sources.Count == 1 ? Path.GetFileNameWithoutExtension(_sources[0]) + " 导出" : "Mica 导出");
                await ExportService.CommitTreeAsync(_temp, destination, _cancel.Token);
            }
            _status.Text = "导出完成，保存路径可在详情中查看。";
            if (_openAfter.IsChecked == true)
            {
                try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(destination) { UseShellExecute = true }); }
                catch (Exception ex) {
                    Serilog.Log.Warning(ex, "导出成功但无法打开结果");
                    _status.Text = "导出已完成，但系统无法打开结果。";
                    _report.ShowMessage("文件已保存", $"保存位置：{destination}\n请在资源管理器中打开，或检查默认应用设置。");
                    return;
                }
            }
            Close();
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { if (!_closed) { _status.Text = "导出未完成，请查看详情。"; _report.ShowMessage("导出未完成", FriendlyError(ex)); Serilog.Log.Warning(ex, "导出交付失败"); } }
        finally { _busy = false; if (_closed) Cleanup(); else { SetOptionsEnabled(true); _save.IsEnabled = true; _prepare.IsEnabled = true; } }
    }
}
