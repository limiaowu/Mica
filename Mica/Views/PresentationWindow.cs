using System.Text.Json;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Mica.Controls;
using Serilog;
using Windows.System;

namespace Mica.Views;

// 专用只读窗口：独立 WebView 和消息白名单，不接入主编辑器的 IpcRouter/保存处理器。
public sealed partial class PresentationWindow : Window
{
    private JsonElement? _snapshot;
    private readonly DisplayArea _targetDisplay;
    private readonly WebView2 _web = new();
    private readonly CoreWebView2Environment _environment;
    private Exception? _initializationError;
    private readonly Grid _root = new();
    private readonly Border _toolbar;
    private readonly Border _outline;
    private readonly PresentationOutline _headings = new();
    private readonly TextBlock _status = new() { Text = "正在准备演示", HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
    private readonly Button _zoom = new() { Content = "100%", MinWidth = 64, Height = 32, Padding = new Thickness(8, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center };
    private double _zoomFactor = 1;
    private readonly Dictionary<string, ToggleButton> _tools = new();
    private bool _closed, _initialized, _ready, _toolbarHovered, _toolbarPopupOpen, _blacked;
    private bool _chromeRequested = true;
    private readonly DispatcherTimer _loadTimeout = new() { Interval = TimeSpan.FromSeconds(25) };

    public PresentationWindow(JsonElement snapshot, AppWindow owner, CoreWebView2Environment environment)
    {
        _environment = environment;
        _targetDisplay = DisplayArea.GetFromWindowId(owner.Id, DisplayAreaFallback.Nearest);
        // WinUI 部分初始化失败只通过此事件报告，Ensure 返回后仍可能没有 Core。
        _web.CoreWebView2Initialized += (_, args) => _initializationError = args.Exception;
        _snapshot = snapshot;
        Title = "Mica 演示";
        var dark = snapshot.GetProperty("dark").GetBoolean();
        _root.RequestedTheme = dark ? ElementTheme.Dark : ElementTheme.Light;
        _root.KeyboardAcceleratorPlacementMode = KeyboardAcceleratorPlacementMode.Hidden;
        _root.Background = Surface(dark);
        Content = _root;
        _root.Children.Add(_web);
        _root.Children.Add(_status);

        var row = CreateToolbar();
        _toolbar = FloatingBorder(dark);
        _toolbar.HorizontalAlignment = HorizontalAlignment.Center;
        _toolbar.VerticalAlignment = VerticalAlignment.Bottom;
        _toolbar.Margin = new Thickness(20);
        _toolbar.Child = new ScrollViewer { Content = row, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollMode = ScrollMode.Enabled };
        _toolbar.PointerEntered += (_, _) => _toolbarHovered = true;
        _toolbar.PointerExited += (_, _) =>
        {
            _toolbarHovered = false;
            if (!_chromeRequested && !_toolbarPopupOpen) _toolbar.Visibility = Visibility.Collapsed;
        };
        _root.Children.Add(_toolbar);

        _headings.HeadingRequested += (_, index) => Send("heading", index);
        _headings.CloseRequested += (_, _) => ToggleOutline();
        _outline = FloatingBorder(dark);
        // 仅背景 30% 透明，内容保持不透明；暗色仍维持阅读对比。
        _outline.Background = new SolidColorBrush(dark
            ? Windows.UI.Color.FromArgb(179, 32, 32, 32)
            : Windows.UI.Color.FromArgb(179, 255, 255, 255));
        _outline.Width = 320; _outline.HorizontalAlignment = HorizontalAlignment.Left;
        _outline.VerticalAlignment = VerticalAlignment.Stretch; _outline.Margin = new Thickness(16, 32, 0, 100);
        _outline.Child = _headings; _outline.Visibility = Visibility.Collapsed;
        _root.Children.Add(_outline);

        var escape = new KeyboardAccelerator { Key = VirtualKey.Escape };
        escape.Invoked += (_, e) => { e.Handled = true; Close(); };
        _root.KeyboardAccelerators.Add(escape);
        var outlineKey = new KeyboardAccelerator { Key = VirtualKey.O };
        outlineKey.Invoked += (_, e) => { e.Handled = true; ToggleOutline(); };
        _root.KeyboardAccelerators.Add(outlineKey);
        _root.SizeChanged += (_, _) => _toolbar.MaxWidth = Math.Max(100, _root.ActualWidth - 40);
        _root.Loaded += InitializeWeb;
        _loadTimeout.Tick += (_, _) =>
        {
            _loadTimeout.Stop();
            _status.Text = "演示加载时间较长。可继续等待，或按 Esc 退出后重试。";
        };
        Closed += (_, _) => { _closed = true; _loadTimeout.Stop(); _snapshot = null; _web.Close(); };
    }

    public void ShowFullScreen()
    {
        // 首次 Activate 完成 WinUI 窗口初始化后，再处理跨屏 DPI 和全屏。
        // 只 Move 左上角会保留新窗口默认尺寸，可能仍跨越其他显示器。
        Activate();
        AppWindow.MoveAndResize(_targetDisplay.WorkArea);
        AppWindow.SetPresenter(AppWindowPresenterKind.FullScreen);
        Log.Information("演示全屏：目标屏幕 {Display}，窗口位置 {Position}，尺寸 {Size}，Presenter {Presenter}",
            _targetDisplay.OuterBounds, AppWindow.Position, AppWindow.Size, AppWindow.Presenter.Kind);
    }


    private static SolidColorBrush Surface(bool dark) => new(dark ? Windows.UI.Color.FromArgb(255, 32, 32, 32) : Windows.UI.Color.FromArgb(255, 250, 250, 250));
    private static Border FloatingBorder(bool dark) => new()
    {
        Padding = new Thickness(10), CornerRadius = new CornerRadius(8), Background = Surface(dark),
        BorderThickness = new Thickness(1), BorderBrush = new SolidColorBrush(Windows.UI.Color.FromArgb(70, 128, 128, 128))
    };
    private void ToggleOutline()
    {
        if (_blacked) return;
        _outline.Visibility = _outline.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
        _web.Focus(FocusState.Programmatic);
    }
    private void Send(string action, object? value = null, bool focusEditor = true)
    {
        if (!_ready || _closed) return;
        _web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { jsonrpc = "2.0", method = "presentation.command", @params = new { action, value } }));
        if (focusEditor) _web.Focus(FocusState.Programmatic);
    }
    private async void InitializeWeb(object sender, RoutedEventArgs e)
    {
        if (_initialized || _closed) return;
        _initialized = true;
        _loadTimeout.Start();
        try
        {
            await _web.EnsureCoreWebView2Async(_environment);
            if (_closed) return;
            if (_initializationError is { } failure)
                throw new InvalidOperationException($"WebView2 初始化失败（0x{failure.HResult:X8}）：{failure.Message}", failure);
            var core = _web.CoreWebView2
                ?? throw new InvalidOperationException("WebView2 初始化结束，但未创建浏览器核心。");
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.SetVirtualHostNameToFolderMapping("editor.mica.local", System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "Editor"), CoreWebView2HostResourceAccessKind.Allow);
            core.AddWebResourceRequestedFilter("https://img.mica.local/*", CoreWebView2WebResourceContext.Image);
            core.WebResourceRequested += EditorHostView.OnImageResourceRequested;
            core.NavigationStarting += (_, args) => { if (args.Uri != "https://editor.mica.local/presentation.html" || _ready) args.Cancel = true; };
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.WebMessageReceived += OnMessage;
            core.ProcessFailed += (_, _) =>
            {
                if (_closed) return;
                _ready = false; _loadTimeout.Stop();
                _status.Text = "演示页面进程异常，请按 Esc 退出后重试。";
                _status.Visibility = Visibility.Visible;
            };
            core.NavigationCompleted += (_, args) => { if (!args.IsSuccess && !_closed) _status.Text = "演示页面加载失败，请退出后重试。"; };
            _web.Source = new Uri("https://editor.mica.local/presentation.html");
        }
        catch (Exception ex)
        {
            _loadTimeout.Stop();
            Log.Warning(ex, "演示 WebView 初始化失败");
            if (!_closed) _status.Text = $"演示初始化失败：{ex.Message}\n请按 Esc 退出。";
        }
    }

    private void OnMessage(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_closed || args.Source != "https://editor.mica.local/presentation.html") return;
        try
        {
            using var doc = JsonDocument.Parse(args.WebMessageAsJson);
            var root = doc.RootElement;
            if (!root.TryGetProperty("method", out var method)) return;
            root.TryGetProperty("params", out var p);
            switch (method.GetString())
            {
                case "presentation.ready":
                    if (_ready || _snapshot is null) return;
                    _ready = true;
                    sender.PostWebMessageAsJson(JsonSerializer.Serialize(new { jsonrpc = "2.0", method = "presentation.load", @params = _snapshot.Value }));
                    _snapshot = null;
                    break;
                case "presentation.loaded": _loadTimeout.Stop(); _status.Visibility = Visibility.Collapsed; _web.Focus(FocusState.Programmatic); break;
                case "presentation.error":
                    _loadTimeout.Stop(); _status.Text = $"演示内容加载失败：{p.GetProperty("message").GetString()}\n请按 Esc 退出。";
                    _status.Visibility = Visibility.Visible;
                    break;
                case "presentation.exit": Close(); break;
                case "presentation.outlineToggle": ToggleOutline(); break;
                case "presentation.chrome":
                    _chromeRequested = p.GetProperty("visible").GetBoolean();
                    if (_chromeRequested || (!_toolbarHovered && !_toolbarPopupOpen))
                        _toolbar.Visibility = _chromeRequested ? Visibility.Visible : Visibility.Collapsed;
                    break;
                case "presentation.blackout":
                    _blacked = p.GetProperty("active").GetBoolean();
                    if (_blacked) { _toolbar.Visibility = Visibility.Collapsed; _outline.Visibility = Visibility.Collapsed; }
                    break;
                case "presentation.zoom": UpdatePresentationZoom(p.GetProperty("factor").GetDouble()); break;
                case "presentation.tool":
                    foreach (var (key, button) in _tools) button.IsChecked = key == p.GetProperty("tool").GetString();
                    break;
                case "presentation.activeHeading":
                    _headings.SetActive(p.GetProperty("index").GetInt32());
                    break;
                case "presentation.outline":
                    _headings.LoadHeadings(p.GetProperty("items"));
                    break;
            }
        }
        catch (Exception ex) { Log.Warning(ex, "处理演示消息失败"); }
    }
}
