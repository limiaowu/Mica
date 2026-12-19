using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Services;
using Serilog;

namespace Mica;

public sealed partial class MainWindow
{
    private DocumentSessionService DocumentSessions => _services.GetRequiredService<DocumentSessionService>();
    private readonly DispatcherTimer _documentMonitor = new() { Interval = TimeSpan.FromMilliseconds(700) };
    private bool _checkingDocuments, _conflictDialogOpen, _documentsClosed, _closingDocuments;
    private int _pendingDocumentLoads;
    private readonly Dictionary<string, string> _dismissedConflicts = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _capturedConflictSessions = [];
    private Views.FileConflictWindow? _conflictWindow;
    private List<DocumentSessionService.Conflict> _documentConflicts = [];

    private void InitializeDocumentSessions()
    {
        _documentMonitor.Tick += async (_, _) => await CheckDocumentsAsync();
        _documentMonitor.Start();
        Closed += (_, _) =>
        {
            _documentsClosed = true; _documentMonitor.Stop();
            _editorLoadCompletion?.TrySetResult(false);
            _conflictWindow?.Close(); DocumentSessions.Dispose();
        };
    }

    // 获取的是 Web 当前实际文档，不借用 SelectedItem（切标签时它已指向下一篇）。
    private async Task<bool> CaptureActiveDocumentAsync(bool save = false)
    {
        if (!_webReady || _documentsClosed || EditorTabs.TabItems.Count == 0) return true;
        try
        {
            var result = await _ipcRouter.SendRequestAsync("editor.documentSnapshot", new { allowBusy = true });
            if (result is not { } snapshot) return false;
            if (snapshot.TryGetProperty("busy", out var busy) && busy.GetBoolean())
            {
                if (save) Log.Warning("文档快照暂不可用: {Reason}",
                    snapshot.TryGetProperty("reason", out var reason) ? reason.GetString() : "unknown");
                return false;
            }
            var path = snapshot.GetProperty("relPath").GetString();
            var session = snapshot.GetProperty("session").GetString();
            if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(session)) return true;
            if (!OpenDocumentPaths().Any(p => SameDocument(p, path))) return true;
            var body = snapshot.GetProperty("body").GetString()!;
            var edit = snapshot.GetProperty("edit").GetInt64();
            await DocumentSessions.ChangeAsync(path, session, body, edit);
            if (save)
            {
                try { await DocumentSessions.SaveAsync(path, session, body, edit); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    Log.Information(ex, "切换前保留未写入内容: {Path}", path);
                    return await DocumentSessions.IsRetainedAsync(path, session, body);
                }
            }
            return true;
        }
        catch (Exception ex) { Log.Debug(ex, "编辑器暂不能提供文档快照"); return false; }
    }

    private IEnumerable<string> OpenDocumentPaths() => EditorTabs.TabItems.OfType<TabViewItem>()
        .Select(t => t.Tag).OfType<string>().ToArray();

    private async Task CheckDocumentsAsync()
    {
        if (_checkingDocuments || !_webReady || _documentsClosed || _closingDocuments || _documentOperation || _pendingDocumentLoads > 0 || _fileService.IsInternalActivity) return;
        _checkingDocuments = true;
        try
        {
            // 正文由 note.changed / note.save 推送到 DocumentSessionService。每 700ms
            // 主动索取完整快照会迫使 WebView 在每轮键入间全文序列化，长文档约 230ms，
            // 造成与退格同步的主线程卡顿。轮询只检查磁盘；真有冲突时再采集最新正文。
            _documentConflicts = await DocumentSessions.CheckAsync(OpenDocumentPaths());
            if (_documentConflicts.Count == 0) _capturedConflictSessions.Clear();
            else if (_documentConflicts.Any(c => !_capturedConflictSessions.Contains(c.Session)))
            {
                if (!await CaptureActiveDocumentAsync()) return;
                foreach (var conflict in _documentConflicts) _capturedConflictSessions.Add(conflict.Session);
                _documentConflicts = await DocumentSessions.CheckAsync(OpenDocumentPaths());
            }
            if (_documentsClosed || _closingDocuments || _documentOperation || _pendingDocumentLoads > 0 || _fileService.IsInternalActivity) return;
            foreach (var conflict in _documentConflicts.ToArray())
            {
                // 有对比/选择正在进行时暂停自动处理；比较窗口仍接收最新快照。
                if (_conflictWindow is not null || _conflictDialogOpen) break;
                if (conflict.Disk is not null && _settings.ExternalChangeBehavior != 0)
                {
                    await ResolveDocumentConflictAsync(conflict, _settings.ExternalChangeBehavior == 1,
                        requireUnchangedLocal: false);
                }
            }
            _documentConflicts = await DocumentSessions.CheckAsync(OpenDocumentPaths());
            foreach (var latest in _documentConflicts) _conflictWindow?.UpdateSnapshot(latest);
            UpdateConflictChrome();
            if (InEditorView && !_closingDocuments && !_documentOperation && !_conflictDialogOpen && _conflictWindow is null &&
                EditorTabs.SelectedItem is TabViewItem { Tag: string path } &&
                _documentConflicts.FirstOrDefault(c => SameDocument(c.Path, path)) is { } current)
            {
                var signature = current.Session;
                if (!_dismissedConflicts.TryGetValue(current.Path, out var previous) || previous != signature)
                    await PromptDocumentConflictAsync(current);
            }
        }
        catch (Exception ex) { Log.Warning(ex, "检查外部文件改动失败"); }
        finally { _checkingDocuments = false; }
    }

    private static bool SameDocument(string a, string b) =>
        string.Equals(DocumentSessionService.Key(a), DocumentSessionService.Key(b), StringComparison.OrdinalIgnoreCase);

    private void UpdateConflictChrome()
    {
        foreach (var tab in EditorTabs.TabItems.OfType<TabViewItem>())
            if (tab.Tag is string path)
                tab.Header = GetTabHeader(path) + (_documentConflicts.Any(c => SameDocument(c.Path, path)) ? " ⚠" : "");
        var current = EditorTabs.SelectedItem is TabViewItem { Tag: string p }
            ? _documentConflicts.FirstOrDefault(c => SameDocument(c.Path, p)) : null;
        ExternalChangeInfoBar.IsOpen = current is not null;
        if (current is not null) _ipcRouter.SendNotification("editor.conflictState", new { session = current.Session, paused = true });
        ExternalChangeInfoBar.Message = current?.Disk is null
            ? "文件已删除或移动。当前内容已保留，请另存为或稍后处理。"
            : "磁盘内容发生变化，此文件已暂停自动保存，当前内容已保留。";
    }

    private async void OnResolveExternalChange(object sender, RoutedEventArgs e)
    {
        if (_conflictWindow is not null) { _conflictWindow.Activate(); return; }
        if (_conflictDialogOpen) return;
        await CaptureActiveDocumentAsync();
        _documentConflicts = await DocumentSessions.CheckAsync(OpenDocumentPaths());
        if (EditorTabs.SelectedItem is TabViewItem { Tag: string path } &&
            _documentConflicts.FirstOrDefault(c => SameDocument(c.Path, path)) is { } conflict)
            await PromptDocumentConflictAsync(conflict);
    }

    private async Task PromptDocumentConflictAsync(DocumentSessionService.Conflict conflict)
    {
        if (_conflictDialogOpen || _documentsClosed) return;
        _conflictDialogOpen = true;
        try
        {
            var deleted = conflict.Disk is null;
            var dialog = new ContentDialog
            {
                XamlRoot = Content.XamlRoot,
                RequestedTheme = ((FrameworkElement)Content).ActualTheme,
                Title = deleted ? "文件已删除或移动" : "文件已在其他程序中修改",
                Content = $"{conflict.Path}\n\n此文件的自动保存已暂停，当前内容已保留。",
                PrimaryButtonText = deleted ? "另存当前内容" : "",
                SecondaryButtonText = deleted ? "丢弃当前内容" : "",
                CloseButtonText = "稍后处理",
                DefaultButton = ContentDialogButton.Close,
            };
            var choice = "later";
            if (!deleted)
            {
                dialog.Resources["ContentDialogMaxWidth"] = 760d;
                dialog.CloseButtonText = "";
                dialog.DefaultButton = ContentDialogButton.None;
                var panel = new StackPanel { Spacing = 12, MinWidth = 0 };
                var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Center };
                panel.Children.Add(new TextBlock { Text = conflict.Path, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
                panel.Children.Add(new TextBlock { Text = "自动保存已暂停，请选择处理方式。", Margin = new Thickness(0, 0, 0, 8) });
                foreach (var (label, action) in new[] { ("从磁盘覆盖", "disk"), ("保留当前内容", "local"), ("比较差异", "compare"), ("稍后处理", "later"), ("设置默认行为", "settings") })
                {
                    var button = new Button { Content = label, HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left };
                    if (action == "local") ToolTipService.SetToolTip(button, "用 Mica 当前内容覆盖磁盘文件");
                    button.Click += (_, _) => { choice = action; dialog.Hide(); };
                    actions.Children.Add(button);
                }
                panel.Children.Add(actions);
                dialog.Content = panel;
            }
            var result = await dialog.ShowAsync();
            _dismissedConflicts[conflict.Path] = conflict.Session;
            if (!deleted)
            {
                // 提示期间的连续写入合并为一个最新快照，不逐个处理历史版本。
                await CaptureActiveDocumentAsync();
                var latest = (await DocumentSessions.CheckAsync(OpenDocumentPaths()))
                    .FirstOrDefault(c => SameDocument(c.Path, conflict.Path));
                if (latest is null) return;
                conflict = latest;
                if (choice == "disk" || choice == "local")
                {
                    if (!await ResolveDocumentConflictAsync(conflict, choice == "disk")) _dismissedConflicts.Remove(conflict.Path);
                }
                else if (choice == "compare") ShowConflictWindow(conflict);
                else if (choice == "settings")
                {
                    NavigateTo(new ViewState(ViewKind.Settings, null));
                    SettingsView.ScrollToExternalChange();
                }
                return;
            }
            if (result == ContentDialogResult.Primary)
            {
                if (deleted) await SaveConflictCopyAsync(conflict);
                else if (!await ResolveDocumentConflictAsync(conflict, true))
                    _dismissedConflicts.Remove(conflict.Path);
            }
            else if (result == ContentDialogResult.Secondary)
            {
                if (!deleted) ShowConflictWindow(conflict);
                else if (await DocumentSessions.DiscardAsync(conflict))
                {
                    foreach (var tab in EditorTabs.TabItems.OfType<TabViewItem>()
                        .Where(t => t.Tag is string p && SameDocument(p, conflict.Path)).ToArray()) RemoveTabFromEditor(tab);
                }
                else _dismissedConflicts.Remove(conflict.Path);
            }
        }
        catch (Exception ex) { Log.Warning(ex, "显示文件冲突失败"); }
        finally { _conflictDialogOpen = false; }
    }

    private async Task<bool> ResolveDocumentConflictAsync(DocumentSessionService.Conflict conflict, bool useDisk,
        bool requireUnchangedLocal = true)
    {
        await _documentLoadGate.WaitAsync();
        try
        {
            if (_pendingDocumentLoads > 0 || _documentsClosed) return false;
            var visible = EditorTabs.SelectedItem is TabViewItem { Tag: string path } && SameDocument(path, conflict.Path);
            var document = await DocumentSessions.ResolveAsync(conflict, useDisk, requireUnchangedLocal);
            if (document is null) return false;
            // 已旋转的可见会话必须装入 Web，再让排队的标签切换采集它；不能因选择变化跳过。
            if (visible && !_documentsClosed) await SendEditorDocument(document);
            _dismissedConflicts.Remove(conflict.Path);
            return true;
        }
        finally { _documentLoadGate.Release(); }
    }

    private void ShowConflictWindow(DocumentSessionService.Conflict conflict)
    {
        if (_conflictWindow is not null) { _conflictWindow.Activate(); return; }
        var window = new Views.FileConflictWindow(conflict, EditorHost.CoreEnvironment,
            ((FrameworkElement)Content).ActualTheme,
            async (c, disk) =>
            {
                if (!await CaptureActiveDocumentAsync()) return false;
                return await ResolveDocumentConflictAsync(c, disk);
            },
            async () =>
            {
                await CaptureActiveDocumentAsync();
                return (await DocumentSessions.CheckAsync(OpenDocumentPaths()))
                    .FirstOrDefault(c => SameDocument(c.Path, conflict.Path));
            }, SaveConflictCopyAsync);
        _conflictWindow = window;
        window.Closed += (_, _) => { if (_conflictWindow == window) _conflictWindow = null; };
        window.Activate();
    }

    private async Task SaveConflictCopyAsync(DocumentSessionService.Conflict conflict)
    {
        var destination = await PickSaveMarkdownPathAsync(GetSuggestedSaveName(conflict.Path) + "-保留副本");
        if (destination is null) return;
        if (SameDocument(destination, conflict.Path)) throw new IOException("请选择其他路径，原文件仍有未处理的冲突。");
        var srcRoot = _settings.ResolveStorageRoot(conflict.Path) ?? Path.GetDirectoryName(conflict.Path)!;
        var destRoot = _settings.ResolveStorageRoot(destination) ?? Path.GetDirectoryName(destination)!;
        await _fileService.SaveSnapshotAsAsync(conflict.Path, srcRoot, conflict.Local, destination, destRoot);
        // 原文件已缺失时，另存成功且快照仍有效即可结束旧恢复会话。
        // 比较窗口另存已有文件仍只生成副本，不替用户决定磁盘冲突。
        if (conflict.Disk is null && await DocumentSessions.DiscardAsync(conflict))
        {
            foreach (var tab in EditorTabs.TabItems.OfType<TabViewItem>()
                .Where(t => t.Tag is string path && SameDocument(path, conflict.Path)).ToArray())
                RemoveTabFromEditor(tab);
        }
        ShowSaveSucceeded(destination);
        await OpenNoteAsync(destination);
    }
}
