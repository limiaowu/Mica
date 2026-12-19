using Mica.Controls;
using Mica.Models;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Input;
using Serilog;
using Windows.ApplicationModel.DataTransfer;

namespace Mica;

public sealed partial class MainWindow
{
    private bool _starredMode;
    private bool _recentMode;
    private ViewKind CurrentEditorViewKind => _starredMode ? ViewKind.Starred : _recentMode ? ViewKind.Recent : ViewKind.Files;
    private readonly PathShortcutGroup[] _starredGroups = [new("笔记本", []), new("文件", []), new("文件夹", [])];
    private readonly PathShortcutGroup[] _recentGroups = [new("笔记本", []), new("文件", []), new("文件夹", [])];
    private PathShortcut[]? _recentMenuSnapshot;
    private PathShortcut[] _pendingRecentMenu = [];
    private readonly HashSet<Notebook> _shortcutNotebooks = [];

    private void InitializePathShortcuts()
    {
        // 两个入口各自持有分组及集合，切换不替换 ItemsSource，也不重放入场动画。
        StarredPathsList.ItemsSource = _starredGroups;
        RecentPathsList.ItemsSource = new CollectionViewSource { IsSourceGrouped = true, Source = _recentGroups }.View;
        RecentTypeFilter.SelectionChanged += (_, _) => RefreshPathShortcuts();
        _settings.NavigationEntriesChanged += () => DispatcherQueue.TryEnqueue(RefreshPathShortcuts);
        _settings.Notebooks.CollectionChanged += (_, _) => DispatcherQueue.TryEnqueue(() => {
            ObserveShortcutNotebooks();
            RefreshPathShortcuts();
        });
        ObserveShortcutNotebooks();
        // 父级文件菜单完全卸载后再提交变更，不能在活动的二级菜单里替换容器。
        RecentMenu.Unloaded += (_, _) => DispatcherQueue.TryEnqueue(RefreshRecentMenu);
        _settings.SidebarFeaturesChanged += () => DispatcherQueue.TryEnqueue(UpdateSidebarFeatures);
        UpdateSidebarFeatures();
        RefreshPathShortcuts();
    }

    private void ObserveShortcutNotebooks()
    {
        foreach (var old in _shortcutNotebooks.Where(n => !_settings.Notebooks.Contains(n)).ToArray())
        {
            old.PropertyChanged -= ShortcutNotebook_PropertyChanged;
            _shortcutNotebooks.Remove(old);
        }
        foreach (var notebook in _settings.Notebooks)
            if (_shortcutNotebooks.Add(notebook)) notebook.PropertyChanged += ShortcutNotebook_PropertyChanged;
    }

    private void ShortcutNotebook_PropertyChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(Notebook.Name) or nameof(Notebook.Path))
            DispatcherQueue.TryEnqueue(RefreshPathShortcuts);
    }

    private PathShortcut DescribeShortcut(PathShortcut shortcut) => shortcut with {
        NotebookName = shortcut.IsDirectory ? _settings.FindNotebookByPath(shortcut.Path)?.Name : null
    };

    private static int ShortcutGroupIndex(PathShortcut shortcut) => shortcut.IsNotebook ? 0 : shortcut.IsDirectory ? 2 : 1;

    private static void SyncShortcutGroups(PathShortcutGroup[] groups, PathShortcut[] paths)
    {
        for (var groupIndex = 0; groupIndex < groups.Length; groupIndex++)
        {
            var source = groups[groupIndex];
            var target = paths.Where(p => ShortcutGroupIndex(p) == groupIndex).ToArray();
            for (var i = 0; i < target.Length; i++)
            {
                if (i < source.Count && source[i] == target[i]) continue;
                var existing = source.IndexOf(target[i]);
                if (existing >= 0) source.Move(existing, i);
                else source.Insert(i, target[i]);
            }
            while (source.Count > target.Length) source.RemoveAt(source.Count - 1);
        }
    }

    private void RefreshPathShortcuts()
    {
        var stars = _settings.StarredPaths.Select(DescribeShortcut).ToArray();
        var recent = _settings.RecentFiles.Select(p => new PathShortcut(p, false))
            .Concat(_settings.RecentFolders.Select(p => new PathShortcut(p, true))).Select(DescribeShortcut).ToArray();
        SyncShortcutGroups(_starredGroups, stars);
        var filteredRecent = RecentTypeFilter.SelectedIndex <= 0 ? recent
            : recent.Where(p => ShortcutGroupIndex(p) == RecentTypeFilter.SelectedIndex - 1).ToArray();
        SyncShortcutGroups(_recentGroups, filteredRecent);
        _pendingRecentMenu = recent;
        RefreshRecentMenu();
        var paths = _recentMode ? filteredRecent : stars;
        StarredPathsScroller.Visibility = _starredMode && paths.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        RecentPathsList.Visibility = _recentMode && paths.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        PathShortcutsEmptyState.Visibility = paths.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        PathShortcutsEmptyState.Text = _recentMode
            ? recent.Length == 0 ? "还没有最近打开的内容。打开过的笔记本、文件和文件夹会显示在这里。" : "这一类别还没有最近记录。"
            : "把常用的笔记本、文件或文件夹加上星标，就能在这里快速找到。右键目录树或标签页即可添加。";
        SidebarSectionCount.Text = (_recentMode ? recent.Length : stars.Length).ToString();
        ClearRecentButton.IsEnabled = recent.Length > 0;
        UpdateVaultNameVisibility();
    }

    private void RefreshRecentMenu()
    {
        // 根菜单显示时整个子菜单保持快照；打开条目或清空记录引发的更新延后到关闭。
        if (RecentMenu.IsLoaded || (_recentMenuSnapshot is not null && _recentMenuSnapshot.SequenceEqual(_pendingRecentMenu))) return;
        var recent = _pendingRecentMenu;
        _recentMenuSnapshot = recent;
        while (RecentMenu.Items.Count > 0) RecentMenu.Items.RemoveAt(RecentMenu.Items.Count - 1);
        // 标题只用非交互分隔项；不把按钮、Expander 或输入拦截塞进原生菜单链。
        if (recent.Length == 0)
            RecentMenu.Items.Add(new MenuFlyoutItem { Text = "暂无记录", IsEnabled = false });
        else
        {
            for (var i = 0; i < _recentGroups.Length; i++)
            {
                var index = i;
                var entries = recent.Where(p => ShortcutGroupIndex(p) == index).ToArray();
                if (entries.Length == 0) continue;
                var title = $"{_recentGroups[i].Title} · {entries.Length}";
                var header = new MenuFlyoutSeparator {
                    Tag = title, Style = (Style)((FrameworkElement)Content).Resources["RecentMenuHeaderStyle"]
                };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(header, title);
                RecentMenu.Items.Add(header);
                foreach (var entry in entries) RecentMenu.Items.Add(CreateShortcutMenuItem(entry, textOnly: true));
            }
        }
        RecentMenu.Items.Add(new MenuFlyoutSeparator());
        var clear = new MenuFlyoutItem { Text = "清空最近记录", IsEnabled = recent.Length > 0 };
        clear.Click += (_, _) => _settings.ClearAllRecent();
        RecentMenu.Items.Add(clear);
    }

    private MenuFlyoutItem CreateShortcutMenuItem(PathShortcut shortcut, bool textOnly = false)
    {
        shortcut = DescribeShortcut(shortcut);
        // 顶部最近菜单只显示名称；标题栏切换器仍保留图标与所在目录。
        var item = new MenuFlyoutItem { Text = shortcut.DisplayName };
        if (!textOnly)
        {
            var parent = Path.GetFileName(shortcut.ParentPath);
            if (!shortcut.IsNotebook && !string.IsNullOrEmpty(parent)) item.Text = $"{shortcut.DisplayName}（{parent}）";
            item.Icon = FileIcons.Create(shortcut.IconName);
        }
        ToolTipService.SetToolTip(item, shortcut.Path);
        item.Click += async (_, _) => await OpenPathShortcutAsync(shortcut);
        return item;
    }

    private async Task OpenPathShortcutAsync(PathShortcut shortcut)
    {
        if (_documentOperation || _closingDocuments || _conflictDialogOpen || _exportPanel is not null) return;
        _documentOperation = true;
        try
        {
            if (!(shortcut.IsDirectory ? Directory.Exists(shortcut.Path) : File.Exists(shortcut.Path)))
            {
                var dialog = new ContentDialog
                {
                    XamlRoot = Content.XamlRoot, Title = "路径不可用",
                    Content = new TextBlock { Text = $"{shortcut.Path}\n\n文件或文件夹可能已移动、删除，或暂时无法访问。可以从最近记录和星标中移除这个路径。", TextWrapping = TextWrapping.Wrap, MaxWidth = 440 },
                    PrimaryButtonText = "移除记录", CloseButtonText = "取消"
                };
                if (await dialog.ShowAsync() == ContentDialogResult.Primary) _settings.RemoveShortcut(shortcut.Path, shortcut.IsDirectory);
                return;
            }
            if (shortcut.IsDirectory)
            {
                if (_settings.FindNotebookByPath(shortcut.Path) is { } notebook) ActivateNotebook(notebook);
                else OpenWorkspaceFolder(shortcut.Path);
                _settings.RecordRecentFolder(shortcut.Path);
            }
            else await OpenMarkdownFileAsync(shortcut.Path);
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "无法打开路径入口: {Path}", shortcut.Path);
            await ShowMessageAsync("无法打开", ex.Message);
        }
        finally
        {
            _documentOperation = false;
            _ = DrainShellRequestsAsync();
        }
    }

    private void UpdateSidebarFeatures()
    {
        // 移除 AutoSuggestBox 引用才能同时隐藏 NavigationView 的窄栏搜索按钮。
        NavView.AutoSuggestBox = _settings.ShowSidebarSearch ? SearchBox : null;
        StarredNavItem.Visibility = _settings.ShowSidebarStarred ? Visibility.Visible : Visibility.Collapsed;
        RecentNavItem.Visibility = _settings.ShowSidebarRecent ? Visibility.Visible : Visibility.Collapsed;
        NotebooksNavItem.Visibility = _settings.ShowSidebarNotebooks ? Visibility.Visible : Visibility.Collapsed;
        if (InEditorView && ((_starredMode && !_settings.ShowSidebarStarred) || (_recentMode && !_settings.ShowSidebarRecent)))
            NavigateTo(new ViewState(ViewKind.Files, null));
        else if (ReferenceEquals(NavView.SelectedItem, NotebooksNavItem) && !_settings.ShowSidebarNotebooks)
            NavView.SelectedItem = null;
    }

    private void ShowSidebarShortcuts(bool recent)
    {
        _outlineMode = false;
        _starredMode = !recent;
        _recentMode = recent;
        RefreshPathShortcuts();
        ShowFilesInternal();
        UpdateOutlineVisibility();
        SetSidebarVisible(true);
    }

    private void ClearRecent_Click(object sender, RoutedEventArgs e) => _settings.ClearAllRecent();

    private async void PathShortcutsList_ItemClick(object sender, ItemClickEventArgs e)
    {
        if (_settings.OpenFileTrigger == 0 && e.ClickedItem is PathShortcut shortcut)
            await OpenPathShortcutAsync(shortcut);
    }

    private async void PathShortcutItem_DoubleTapped(object sender, DoubleTappedRoutedEventArgs e)
    {
        e.Handled = true;
        if (_settings.OpenFileTrigger != 0 && sender is FrameworkElement { DataContext: PathShortcut shortcut })
            await OpenPathShortcutAsync(shortcut);
    }

    private async void PathShortcutsList_PreviewKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != Windows.System.VirtualKey.Enter || sender is not ListViewBase { SelectedItem: PathShortcut shortcut }) return;
        e.Handled = true;
        await OpenPathShortcutAsync(shortcut);
    }

    private void PathShortcutItem_RightTapped(object sender, RightTappedRoutedEventArgs e)
    {
        if (sender is not FrameworkElement { DataContext: PathShortcut shortcut } anchor) return;
        var menu = new MenuFlyout();
        var open = new MenuFlyoutItem {
            Text = shortcut.IsNotebook ? "打开笔记本" : shortcut.IsDirectory ? "作为工作区打开" : "打开",
            Icon = shortcut.IsDirectory ? FileIcons.Create(shortcut.IsNotebook ? "openNotebook" : "workspace")
                : new FontIcon { Glyph = GlyphOpen, FontSize = 16 }
        };
        open.Click += async (_, _) => await OpenPathShortcutAsync(shortcut);
        menu.Items.Add(open);
        AddStarMenuItem(menu, shortcut.Path, shortcut.IsDirectory);
        var copy = new MenuFlyoutItem { Text = "复制路径", Icon = FileIcons.Create("copyPath") };
        copy.Click += (_, _) => { var data = new DataPackage(); data.SetText(shortcut.Path); Clipboard.SetContent(data); };
        menu.Items.Add(copy);
        var reveal = new MenuFlyoutItem { Text = "在资源管理器中显示", Icon = FileIcons.Create("openFolder") };
        reveal.Click += (_, _) => RevealInExplorer(new FileNode { RelPath = shortcut.Path, Name = shortcut.DisplayName, IsDirectory = shortcut.IsDirectory });
        menu.Items.Add(reveal);
        if (_recentMode)
        {
            menu.Items.Add(new MenuFlyoutSeparator());
            var remove = new MenuFlyoutItem { Text = "从最近记录中移除", Icon = FileIcons.Create("removeRecent") };
            remove.Click += (_, _) => _settings.RemoveRecent(shortcut.Path, shortcut.IsDirectory);
            menu.Items.Add(remove);
        }
        menu.ShowAt(anchor, e.GetPosition(anchor));
        e.Handled = true;
    }

    private void AddStarMenuItem(MenuFlyout menu, string path, bool isDirectory)
    {
        var starred = _settings.IsStarred(path);
        var item = new MenuFlyoutItem { Text = starred ? "取消星标" : "添加星标", Icon = FileIcons.Create(starred ? "starFilled" : "star") };
        item.Click += (_, _) => _settings.ToggleStarred(path, isDirectory);
        menu.Items.Add(item);
    }
}
