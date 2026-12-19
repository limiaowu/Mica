using Microsoft.UI.Xaml.Controls;
using Serilog;

namespace Mica;

public sealed partial class MainWindow
{
    private MenuFlyout CreateTabContextMenu(TabViewItem tab, string path)
    {
        var menu = new MenuFlyout();
        var save = new MenuFlyoutItem { Text = "保存", Icon = new SymbolIcon(Symbol.Save) };
        var export = new MenuFlyoutItem { Text = "导出", Icon = Controls.FileIcons.Create("export") };
        var reveal = new MenuFlyoutItem { Text = "在资源管理器中显示", Icon = Controls.FileIcons.Create("openFolder") };
        var close = new MenuFlyoutItem { Text = "关闭", Icon = Controls.FileIcons.Create("closeFile") };
        var closeOthers = new MenuFlyoutItem { Text = "关闭其他标签页", Icon = Controls.FileIcons.Create("closeOtherTabs") };
        var closeRight = new MenuFlyoutItem { Text = "关闭右侧标签页", Icon = Controls.FileIcons.Create("closeRightTabs") };
        var star = new MenuFlyoutItem();
        TabViewItem[] others = [], right = [];
        // 每次打开时固定目标；另存为或重命名后读取新路径，后台右键不切换标签。
        bool TargetExists() => !string.IsNullOrEmpty(path) && EditorTabs.TabItems.Contains(tab) &&
            tab.Tag is string current && SameDocument(current, path);
        bool Available() => TargetExists() && !_documentOperation && !_closingDocuments &&
            !_conflictDialogOpen && _pendingDocumentLoads == 0 && _exportPanel is null;
        menu.Opening += (_, _) =>
        {
            path = tab.Tag as string ?? "";
            save.IsEnabled = export.IsEnabled = close.IsEnabled = Available();
            var tabs = EditorTabs.TabItems.OfType<TabViewItem>().ToArray();
            others = tabs.Where(t => !ReferenceEquals(t, tab)).ToArray();
            right = tabs.Skip(Array.IndexOf(tabs, tab) + 1).ToArray();
            closeOthers.IsEnabled = Available() && others.Length > 0;
            closeRight.IsEnabled = Available() && right.Length > 0;
            reveal.IsEnabled = TargetExists() && File.Exists(path);
            star.Text = _settings.IsStarred(path) ? "取消星标" : "添加星标";
            star.Icon = Controls.FileIcons.Create(_settings.IsStarred(path) ? "starFilled" : "star");
            star.IsEnabled = TargetExists();
        };
        save.Click += async (_, _) => { if (Available()) await SaveTabDocumentAsync(tab, path); };
        export.Click += (_, _) => { if (Available()) OpenExport([path]); };
        close.Click += async (_, _) => { if (Available()) await CloseTabAsync(tab); };
        closeOthers.Click += async (_, _) => { if (Available()) await CloseTabGroupAsync(others); };
        closeRight.Click += async (_, _) => { if (Available()) await CloseTabGroupAsync(right); };
        reveal.Click += (_, _) =>
        {
            if (TargetExists() && File.Exists(path))
                RevealInExplorer(new Models.FileNode { RelPath = path, Name = Path.GetFileName(path), IsDirectory = false });
        };
        star.Click += (_, _) => { if (TargetExists()) _settings.ToggleStarred(path, isDirectory: false); };
        menu.Items.Add(save);
        menu.Items.Add(export);
        menu.Items.Add(reveal);
        menu.Items.Add(star);
        menu.Items.Add(new MenuFlyoutSeparator());
        menu.Items.Add(close);
        menu.Items.Add(closeOthers);
        menu.Items.Add(closeRight);
        return menu;
    }

    private async Task CloseTabGroupAsync(TabViewItem[] tabs)
    {
        if (_documentOperation || _closingDocuments || _conflictDialogOpen || _pendingDocumentLoads > 0) return;
        var selected = EditorTabs.SelectedItem;
        var editorEnabled = EditorHost.IsEnabled;
        var tabsEnabled = EditorTabs.IsEnabled;
        _documentOperation = _closingDocuments = true;
        EditorHost.IsEnabled = EditorTabs.IsEnabled = false;
        try
        {
            // 当前文档最后关闭，防止批处理中切换标签并重载共享编辑器。
            foreach (var tab in tabs.OrderBy(t => ReferenceEquals(t, selected)))
            {
                if (!EditorTabs.TabItems.Contains(tab)) continue;
                // 复用单标签的草稿、恢复副本与取消流程；取消即停止后续关闭。
                if (!await CloseTabCoreAsync(tab)) break;
            }
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "批量关闭标签页失败");
            await ShowMessageAsync("无法关闭文档", ex.Message);
        }
        finally
        {
            _closingDocuments = false;
            try
            {
                if (!ReferenceEquals(selected, EditorTabs.SelectedItem)) await LoadSelectedDocumentAsync();
            }
            finally
            {
                EditorHost.IsEnabled = editorEnabled;
                EditorTabs.IsEnabled = tabsEnabled;
                _documentOperation = false;
                _ = DrainShellRequestsAsync();
            }
        }
    }

    private async Task SaveTabDocumentAsync(TabViewItem tab, string path)
    {
        _documentOperation = true;
        var enabled = EditorHost.IsEnabled;
        EditorHost.IsEnabled = false;
        try
        {
            if (ReferenceEquals(EditorTabs.SelectedItem, tab))
            {
                if (!await SaveCurrentEditorAsync()) return;
            }
            else
            {
                // 后台标签由会话保存，沿用磁盘指纹及恢复副本保护，不重建 WebView/session。
                await DocumentSessions.SaveRetainedAsync(path);
            }
            ShowSaveSucceeded(path);
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "保存标签页失败: {Path}", path);
            await ShowMessageAsync("保存失败", $"当前内容尚未成功写入磁盘。\n\n原因：{ex.Message}");
        }
        finally
        {
            EditorHost.IsEnabled = enabled;
            _documentOperation = false;
            _ = DrainShellRequestsAsync();
        }
    }
}
