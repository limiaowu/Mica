using System.Collections.ObjectModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.ApplicationModel.DataTransfer;
using Windows.Graphics;
using Windows.Storage.Pickers;
using Mica.Models;
using Mica.Services;
using Mica.IPC;
using Mica.IPC.Handlers;
using Serilog;

namespace Mica;

// Part of the MainWindow partial class. Editor tabs (TabView): open note, session persist/restore.
public sealed partial class MainWindow
{
    // --- Tabs (TabView) ---

    // SelectionChanged 会跨 await 读盘；快速切换标签时，较早的慢读盘可能比新标签更晚完成。
    // 版本号保证只有最后一次选择能向共享 WebView 提交 editor.load。
    private readonly SemaphoreSlim _documentLoadGate = new(1, 1);
    private TaskCompletionSource<bool>? _editorLoadCompletion;
    private long _tabLoadVersion;
    private long? _editorReadingVersion;
    private string? _editorLoadingSession;
    private bool _restoringTabs, _editorLoadFailed;
    private string? _newNoteFocusPath;
    private long _newNoteFocusVersion;

    private Task<bool> SendEditorDocument(DocumentSessionService.Load document)
    {
        _editorLoadCompletion = new(TaskCreationOptions.RunContinuationsAsynchronously);
        _editorLoadingSession = document.session;
        _editorLoadFailed = false;
        UpdateEditorChrome();
        _ipcRouter.SendNotification("editor.load", document);
        return _editorLoadCompletion.Task;
    }

    private void CompleteEditorLoad(string path, string session, bool success)
    {
        if (_documentsClosed || _editorLoadingSession != session) return;
        _editorLoadCompletion?.TrySetResult(success);
        _editorLoadingSession = null;
        if (EditorTabs.SelectedItem is not TabViewItem { Tag: string selected } || !SameDocument(path, selected)) return;
        _editorLoadFailed = !success;
        UpdateEditorChrome();
        if (_newNoteFocusPath is not { } focusPath || !SameDocument(path, focusPath)) return;
        _newNoteFocusPath = null;
        var version = _newNoteFocusVersion;
        if (!success) return;
        // 等当前加载和原生控件事件提交完再聚焦；不以固定延时猜测 Web 是否就绪。
        DispatcherQueue.TryEnqueue(() =>
        {
            if (_documentsClosed || _closingDocuments || !InEditorView || version != _tabLoadVersion ||
                EditorTabs.SelectedItem is not TabViewItem { Tag: string current } || !SameDocument(current, path)) return;
            EditorHost.FocusEditor();
            _ipcRouter.SendNotification("editor.focus", new { relPath = path });
        });
    }

    private async void RetryEditorLoad_Click(object sender, RoutedEventArgs e) => await LoadSelectedDocumentAsync();

    // `fullPath` is an ABSOLUTE path (the tab token). Tabs are notebook-independent so an
    // open file keeps saving/loading after the active notebook changes; the absolute token
    // round-trips through editor.load → note.save and resolves regardless of current root.
    private Task OpenNoteAsync(string fullPath, bool focusAfterLoad = false)
    {
        if (focusAfterLoad) _newNoteFocusPath = fullPath;
        try
        {
            foreach (TabViewItem tab in EditorTabs.TabItems)
            {
                if (tab.Tag is string path && string.Equals(path, fullPath, StringComparison.OrdinalIgnoreCase))
                {
                    EditorTabs.SelectedItem = tab;
                    UpdateEditorChrome();
                    return Task.CompletedTask;
                }
            }

            var tabItem = new TabViewItem
            {
                Header = GetTabHeader(fullPath),
                Tag = fullPath,
                IsClosable = _settings.TabCloseButtonMode != 2,
                // TabView 的原生模板会复用 IconSource；单色位图避免再次共享不可复用的路径几何。
                IconSource = new BitmapIconSource { UriSource = new Uri("ms-appx:///Assets/markdown-icon.png"), ShowAsMonochrome = true }
            };
            // 把关闭按钮（×）的 ToolTip「(Ctrl+F4)」改成「(Ctrl+W)」。用原生 TabViewItem + Loaded 钩子，
            // 而非子类化——子类化会丢默认模板导致标签头不渲染。详见 OnTabCloseButtonTooltip。
            tabItem.Loaded += OnTabItemLoaded;
            tabItem.ContextFlyout = CreateTabContextMenu(tabItem, fullPath);
            EditorTabs.TabItems.Add(tabItem);
            EditorTabs.SelectedItem = tabItem;
            UpdateEditorChrome(); // 有笔记了，显示编辑区面板（直接调用，不依赖 TabItemsChanged 事件）
        }
        catch (Exception ex)
        {
            Log.Error(ex, "Failed to open note: {FullPath}", fullPath);
        }
        return Task.CompletedTask;
    }

    private async Task OpenLocalMarkdownLinkAsync(string href)
    {
        if (EditorTabs.SelectedItem is not TabViewItem { Tag: string currentPath }) return;

        try
        {
            var separator = href.IndexOfAny(['#', '?']);
            var pathPart = separator >= 0 ? href[..separator] : href;
            if (string.IsNullOrWhiteSpace(pathPart)) return;

            // 绝对 URI 继续由 host.openExternal 的协议白名单处理；本入口只解析相对文件路径。
            if (Uri.TryCreate(pathPart, UriKind.Absolute, out _)) return;
            pathPart = Uri.UnescapeDataString(pathPart)
                .Replace('/', Path.DirectorySeparatorChar);
            if (Path.IsPathRooted(pathPart)
                || !string.Equals(Path.GetExtension(pathPart), ".md", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }

            var currentDirectory = Path.GetDirectoryName(currentPath);
            if (string.IsNullOrEmpty(currentDirectory)) return;
            var fullPath = Path.GetFullPath(Path.Combine(currentDirectory, pathPart));
            if (!File.Exists(fullPath))
            {
                Log.Warning("相对 Markdown 链接不存在: {Href} -> {FullPath}", href, fullPath);
                return;
            }

            await OpenNoteAsync(fullPath);
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or UriFormatException)
        {
            Log.Warning(ex, "无法解析相对 Markdown 链接: {Href}", href);
        }
    }

    private async void EditorTabs_SelectionChanged(object sender, SelectionChangedEventArgs args)
    {
        if (_closingDocuments) { ++_tabLoadVersion; return; }
        await LoadSelectedDocumentAsync();
    }

    private async Task LoadSelectedDocumentAsync()
    {
        var loadVersion = ++_tabLoadVersion;
        if (_newNoteFocusPath is { } focusPath &&
            EditorTabs.SelectedItem is TabViewItem { Tag: string focusTarget } && SameDocument(focusPath, focusTarget))
            _newNoteFocusVersion = loadVersion;
        else _newNoteFocusPath = null;
        if (EditorTabs.SelectedItem is TabViewItem selectedTab && selectedTab.Tag is string relPath)
        {
            _pendingDocumentLoads++;
            _editorReadingVersion = loadVersion;
            _editorLoadFailed = false;
            UpdateEditorChrome();
            await _documentLoadGate.WaitAsync();
            try
            {
                if (_editorLoadCompletion is { Task.IsCompleted: false } pending) await pending.Task;
                if (loadVersion != _tabLoadVersion || _documentsClosed) return;
                if (!await CaptureActiveDocumentAsync(save: true))
                    throw new IOException("未能保留上一文档的输入，已停止切换。请完成输入后重试。");
                if (loadVersion != _tabLoadVersion) return;
                var document = await DocumentSessions.OpenAsync(relPath);
                // OpenAsync 已旋转会话，即使选择刚变化也须完成本次加载；下一请求随后采集正确的会话。
                if (_documentsClosed) return;
                if (!await SendEditorDocument(document)) throw new IOException("编辑器未能加载文档。");
                if (loadVersion != _tabLoadVersion) return;
                SetActiveFile(relPath);
                _settings.RecordRecentFile(relPath);
                PersistOpenTabs();
                FlushPendingReveal(); // 维护页「定位」：load 之后补发挂起的 editor.reveal
            }
            catch (Exception ex)
            {
                Log.Error(ex, "Failed to load tab content: {RelPath}", relPath);
                if (loadVersion == _tabLoadVersion)
                {
                    _editorLoadingSession = null;
                    _editorLoadFailed = true;
                }
            }
            finally
            {
                _documentLoadGate.Release();
                _pendingDocumentLoads--;
                if (_editorReadingVersion == loadVersion)
                {
                    _editorReadingVersion = null;
                    UpdateEditorChrome();
                }
            }
        }
    }

    private async void EditorTabs_TabCloseRequested(TabView sender, TabViewTabCloseRequestedEventArgs args)
    {
        await CloseTabAsync(args.Tab);
    }

    // Reflect tab adds / removes / drag-reorders into the active notebook's saved
    // session. Suppressed during programmatic teardown/restore (see _suppressTabPersist).
    private void EditorTabs_TabItemsChanged(TabView sender, Windows.Foundation.Collections.IVectorChangedEventArgs args)
    {
        PersistOpenTabs();
        // Re-assert the close-button mode once a newly inserted tab's container is
        // realized, so it honors OnPointerOver instead of showing the × permanently.
        if (args.CollectionChange == Windows.Foundation.Collections.CollectionChange.ItemInserted)
            DispatcherQueue.TryEnqueue(ApplyTabCloseButton);
    }

    // 空状态与加载状态分开；加载时保持 WebView 可测量，不能用 Collapsed 让正文在零尺寸中初始化。
    // 增删标签、恢复会话、工作区变化及当前会话加载完成时主动更新，不依赖 TabItemsChanged。
    private void UpdateEditorChrome()
    {
        var hasNote = EditorTabs.TabItems.Count > 0;
        var restoring = !hasNote && (_pendingRestoreFiles is { Count: > 0 } || _restoringTabs ||
            _openingShellDocument || _shellRequests.Any(args => args.Any(p => p.EndsWith(".md", StringComparison.OrdinalIgnoreCase))));
        if (!hasNote && !restoring)
        {
            _editorReadingVersion = null;
            _editorLoadingSession = null;
            _editorLoadFailed = false;
        }
        var loading = restoring || (hasNote && (_editorReadingVersion is not null || _editorLoadingSession is not null));
        var showLoadState = loading || (hasNote && _editorLoadFailed);
        EditorPanel.Visibility = hasNote || restoring ? Visibility.Visible : Visibility.Collapsed;
        EditorEmptyState.Visibility = !hasNote && !restoring ? Visibility.Visible : Visibility.Collapsed;
        EditorWorkspaceHint.Visibility = _fileService.CurrentFolder is not null ? Visibility.Visible : Visibility.Collapsed;
        EditorLoadingState.Visibility = showLoadState ? Visibility.Visible : Visibility.Collapsed;
        EditorDocumentLoadingRing.IsActive = loading;
        EditorDocumentLoadingRing.Visibility = loading ? Visibility.Visible : Visibility.Collapsed;
        EditorLoadingText.Text = loading ? "正在加载文档" : "文档加载失败，请重试或关闭此标签页";
        EditorLoadRetryButton.Visibility = !loading && _editorLoadFailed ? Visibility.Visible : Visibility.Collapsed;
        // 透明度只隐藏旧正文，不改变 WebView 的布局或共享编辑器会话。
        EditorHost.Opacity = showLoadState ? 0 : 1;
        EditorHost.IsHitTestVisible = !showLoadState;
        EditorHost.IsEnabled = !showLoadState && !_documentOperation && !_closingDocuments && !_fileTransferRunning;
        EditorFormattingToolbar.IsEnabled = hasNote && !showLoadState;
    }

    // Snapshot the open tabs (in order) + the active one into settings.
    private void PersistOpenTabs()
    {
        if (_suppressTabPersist) return;
        var open = new List<string>();
        foreach (TabViewItem t in EditorTabs.TabItems)
            if (t.Tag is string p) open.Add(p);
        var active = (EditorTabs.SelectedItem as TabViewItem)?.Tag as string;
        _settings.SetActiveOpenFiles(open, active);
    }

    // Reopen a saved set of tabs and select the previously active one. Persistence is
    // suppressed during the rebuild so we don't clobber the saved set mid-flight.
    private async Task RestoreTabsAsync(List<string> files, string? activeFile)
    {
        _suppressTabPersist = true;
        _restoringTabs = true;
        UpdateEditorChrome();
        try
        {
            foreach (var f in files)
                await OpenNoteAsync(f);

            foreach (TabViewItem t in EditorTabs.TabItems)
            {
                if (t.Tag is string p && p == activeFile)
                {
                    EditorTabs.SelectedItem = t;
                    break;
                }
            }
        }
        finally
        {
            _suppressTabPersist = false;
            _restoringTabs = false;
            UpdateEditorChrome();
        }
        PersistOpenTabs();
    }

    // Apply the tab close-button preference, mirroring WinUI's TabView design:
    // mode 2 (始终隐藏) makes every tab non-closable so no × shows; modes 0/1 keep
    // tabs closable and only differ in CloseButtonOverlayMode — OnPointerOver
    // (当前标签常显、其余悬停才显) vs. Always (全部常显).
    private void ApplyTabCloseButton()
    {
        var mode = _settings.TabCloseButtonMode;
        var closable = mode != 2;
        foreach (TabViewItem t in EditorTabs.TabItems)
            t.IsClosable = closable;
        // A freshly added tab can fail to inherit the TabView's current overlay mode
        // (WinUI quirk: it keeps the × always visible even when unselected). Setting
        // the same value is a no-op, so bounce through Auto to force a real property
        // change that re-propagates to every realized tab. Both writes happen before
        // the next render, so there's no visible flicker.
        EditorTabs.CloseButtonOverlayMode = TabViewCloseButtonOverlayMode.Auto;
        EditorTabs.CloseButtonOverlayMode = mode == 1
            ? TabViewCloseButtonOverlayMode.Always
            : TabViewCloseButtonOverlayMode.OnPointerOver;
    }

    // WinUI 把关闭按钮（×）的 ToolTip「关闭选项卡 (Ctrl+F4)」硬编码在内部资源里，没有公开属性可改，
    // (Ctrl+F4) 还是内置快捷键拼出来的。官方仓库（#8719/#4930）推荐：Loaded 时用 VisualTreeHelper
    // 找到模板里固定命名 "CloseButton" 的按钮，覆盖其 ToolTip。Ctrl+F4 内置键仍可用、只是不再显示。
    // 注意：必须用原生 TabViewItem（子类化会丢默认模板、标签头不渲染）；找不到按钮时静默跳过，
    // 最坏只是提示没改成 Ctrl+W，绝不影响标签本身。
    private void OnTabItemLoaded(object sender, RoutedEventArgs e)
    {
        if (sender is TabViewItem item && FindChildByName(item, "CloseButton") is { } closeButton)
            ToolTipService.SetToolTip(closeButton, "关闭标签页 (Ctrl+W)");
    }

    // 按名称在可视化树中递归查找子控件。
    private static FrameworkElement? FindChildByName(DependencyObject parent, string name)
    {
        var count = VisualTreeHelper.GetChildrenCount(parent);
        for (var i = 0; i < count; i++)
        {
            var child = VisualTreeHelper.GetChild(parent, i);
            if (child is FrameworkElement fe && fe.Name == name)
                return fe;
            if (FindChildByName(child, name) is { } found)
                return found;
        }
        return null;
    }

}
