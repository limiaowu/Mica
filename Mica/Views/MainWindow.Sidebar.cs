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
using Microsoft.UI.Xaml.Media.Animation;
using Windows.ApplicationModel.DataTransfer;
using Windows.Graphics;
using Windows.Storage.Pickers;
using Mica.Models;
using Mica.Services;
using Mica.IPC;
using Mica.IPC.Handlers;
using Serilog;

namespace Mica;

// Part of the MainWindow partial class. Sidebar (file tree / outline) header, outline, search, splitter.
public sealed partial class MainWindow
{
    // --- Sidebar views (目录树 / 大纲), chosen from the SelectorBar above the panel ---

    // 防止 UpdateSidebarToggle 程序化设置 SelectedItem 时回环触发 SelectionChanged。
    private bool _syncingSelector;

    // 用户点切换条：仅在与当前状态不一致时切视图（避免回环 + 重复切换）。
    private void SidebarSelector_SelectionChanged(SelectorBar sender, SelectorBarSelectionChangedEventArgs args)
    {
        if (_syncingSelector) return;
        if (ReferenceEquals(sender.SelectedItem, SelectorOutline)) { if (!_outlineMode) ShowSidebarOutline(); }
        else { if (_outlineMode) ShowSidebarFiles(); }
    }

    // Reflect _outlineMode on the SelectorBar (no-op if already on the right item).
    private void UpdateSidebarToggle()
    {
        _syncingSelector = true;
        SidebarSelector.SelectedItem = _outlineMode ? SelectorOutline : SelectorFiles;
        _syncingSelector = false;
    }

    // --- Tree/大纲 panel resize (drag the grip on TreePanel's right edge → TreePanel.Width) ---
    // The grip is HorizontalAlignment=Right inside TreePanel, so it tracks the edge with no manual
    // positioning, and hides with the panel when collapsed.

    private bool _resizingPane;
    private double _paneResizeStartX;
    private double _paneResizeStartWidth;

    // 侧栏（工作区）最小宽度：抬到 224，容纳工具条「左段(3 键)+视图组(3 键)」，避免多选/编辑按钮被裁
    // （2026-06，原为 200 会裁掉部分按钮）。窗口最小宽度仍是 MinWidthDip(800)。
    private const double SidebarMinWidth = 224;

    // 把侧栏宽夹到 [224, min(520, 可用宽)]。
    // ★原先这里还减去 EditorMinWidth(500) 给编辑区留「表格浮动条三行可见」的硬下限——已按用户要求取消
    //   （该下限反而让表格到达后仍被继续压窄；浮动条逻辑用户后续会重做）。编辑区不被侧栏挤爆，改由
    //   「侧栏最多 520」这一上限来兜底。拖动与窗口缩放共用本方法。
    private double ClampSidebarWidth(double w)
    {
        double upper = Math.Max(SidebarMinWidth, Math.Min(520, EditorSurface.ActualWidth));
        return Math.Clamp(w, SidebarMinWidth, upper);
    }

    private void OnPaneResizePressed(object sender, PointerRoutedEventArgs e)
    {
        _resizingPane = true;
        _paneResizeStartX = e.GetCurrentPoint((UIElement)Content).Position.X;
        _paneResizeStartWidth = TreePanel.ActualWidth;
        PaneResizeGrip.CapturePointer(e.Pointer);
    }

    private void OnPaneResizeMoved(object sender, PointerRoutedEventArgs e)
    {
        if (!_resizingPane) return;
        var x = e.GetCurrentPoint((UIElement)Content).Position.X;
        TreePanel.Width = ClampSidebarWidth(_paneResizeStartWidth + (x - _paneResizeStartX));
    }

    // 窗口/编辑面板变窄时主动收紧侧栏——否则固定像素的 TreePanel 不动、只压编辑区，且之后一拖侧栏
    // 就因上限（min(520,可用宽)）骤降而跳变。SizeChanged 时按当前可用宽重夹一次。
    private void EditorSurface_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (_resizingPane) return;                              // 拖动中由 OnPaneResizeMoved 管，避免抖动
        if (TreePanel.Visibility != Visibility.Visible) return; // 侧栏收起时不动它
        double target = ClampSidebarWidth(TreePanel.ActualWidth);
        if (Math.Abs(target - TreePanel.ActualWidth) > 0.5)
        {
            TreePanel.Width = target;
            _settings.SidebarWidth = target;
        }
    }

    private void OnPaneResizeReleased(object sender, PointerRoutedEventArgs e)
    {
        _resizingPane = false;
        PaneResizeGrip.ReleasePointerCapture(e.Pointer);
        _settings.SidebarWidth = TreePanel.Width; // persist
    }

    private void ShowSidebarFiles()
    {
        _outlineMode = false;
        _starredMode = false;
        _recentMode = false;
        NavView.SelectedItem = WorkspaceNavItem;
        UpdateSidebarHeader();
        UpdateSidebarToggle();
        OutlineToolbar.Visibility = Visibility.Collapsed;
        OutlineSearch.Visibility = Visibility.Collapsed;
        OutlineList.Visibility = Visibility.Collapsed;
        OutlineEmptyState.Visibility = Visibility.Collapsed;
        SetSidebarVisible(true);
    }

    private void ShowSidebarOutline()
    {
        _outlineMode = true;
        _starredMode = false;
        _recentMode = false;
        NavView.SelectedItem = WorkspaceNavItem;
        UpdateSidebarHeader();
        UpdateSidebarToggle();
        TreeToolbar.Visibility = Visibility.Collapsed;
        RootDropRow.Visibility = Visibility.Collapsed;
        FileTreeScroller.Visibility = Visibility.Collapsed;
        SetSidebarVisible(true);
        UpdateOutlineVisibility();
        FollowCurrentOutlineOnShow();
    }

    // 侧栏头部（原路径区+笔记本名）已删（2026-06 美化）。现仅同步树顶「根目录行」的名称——
    // 笔记本名标题栏已显示，路径不再在侧栏重复。普通文件夹使用磁盘目录名。
    private void UpdateRootRowIcon(bool isNotebook)
    {
        // 普通文件夹复用树子目录的原生字形；笔记本保留独立矢量图标。
        RootRowFolderIcon.Visibility = isNotebook ? Visibility.Collapsed : Visibility.Visible;
        RootRowIcon.Visibility = isNotebook ? Visibility.Visible : Visibility.Collapsed;
    }

    private void UpdateSidebarHeader()
    {
        var notebook = CurrentWorkspaceNotebook;
        var name = notebook?.Name ?? _fileService.FolderName;
        RootRowName.Text = string.IsNullOrEmpty(name) ? "工作区" : name;
        UpdateRootRowIcon(notebook is not null);
        // 悬浮根目录行＝显示笔记本完整路径（名称太长也能看全）。无打开文件夹时不挂 ToolTip。
        ToolTipService.SetToolTip(RootDropRow, _fileService.CurrentFolder);
        UpdateWorkspaceEmptyState();
    }

    // 没有目录时隐藏无操作对象的树工具，不显示虚假的“工作区”根行。
    private void UpdateWorkspaceEmptyState()
    {
        var hasFolder = _fileService.CurrentFolder is not null;
        var showTree = !_outlineMode && !_starredMode && !_recentMode && hasFolder;
        TreeToolbar.Visibility = RootDropRow.Visibility = FileTreeScroller.Visibility =
            showTree ? Visibility.Visible : Visibility.Collapsed;
        WorkspaceEmptyState.Visibility = !_outlineMode && !_starredMode && !_recentMode && !hasFolder ? Visibility.Visible : Visibility.Collapsed;
        OpenNotebookFromEmptyButton.Visibility = _settings.Notebooks.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        SidebarDivider.Visibility = !_starredMode && !_recentMode && (_outlineMode || hasFolder) ? Visibility.Visible : Visibility.Collapsed;
        var shortcuts = _starredMode || _recentMode;
        PathShortcutsPanel.Visibility = shortcuts ? Visibility.Visible : Visibility.Collapsed;
        SidebarSelector.Visibility = shortcuts ? Visibility.Collapsed : Visibility.Visible;
        SidebarShortcutsHeader.Visibility = ShortcutsToolbar.Visibility = shortcuts ? Visibility.Visible : Visibility.Collapsed;
        SidebarSectionTitle.Text = _recentMode ? "最近打开" : "星标";
        RecentTools.Visibility = _recentMode ? Visibility.Visible : Visibility.Collapsed;
        StarredHint.Visibility = _starredMode ? Visibility.Visible : Visibility.Collapsed;
        ClearRecentButton.Visibility = _recentMode ? Visibility.Visible : Visibility.Collapsed;
        UpdateEditorChrome();
    }

    private void OpenNotebookFromEmpty_Click(object sender, RoutedEventArgs e) =>
        NavigateTo(new ViewState(ViewKind.Home, null));

    private async void NewNotebookFromEmpty_Click(object sender, RoutedEventArgs e) =>
        await ShowNotebookFormAsync(null);

    // Title-bar chrome that's editor-only. Called from every view switch (Show*Internal,
    // FolderChanged, SetSidebarVisible) so the title bar reflects the current surface:
    //  • MainMenuBar  — File/Edit/Paragraph/... only make sense in the editor; hidden on the
    //    notebook/settings overlay pages (this also disables their keyboard accelerators,
    //    so e.g. Ctrl+N can't create a file while you're in 设置).
    //  • VaultSwitcher (centered notebook switcher) — shown only in the editor with a notebook
    //    open, so no dangling chevron is left near the caption buttons on the overlay pages.
    private void UpdateVaultNameVisibility()
    {
        var inEditor = EditorSurface.Visibility == Visibility.Visible;
        MainMenuBar.Visibility = inEditor ? Visibility.Visible : Visibility.Collapsed;
        VaultNameText.Text = CurrentWorkspaceNotebook?.Name ?? _fileService.FolderName ?? "切换工作区";
        var showSwitcher = inEditor && (_fileService.CurrentFolder is not null || _settings.Notebooks.Count > 0 || _settings.RecentFolders.Count > 0);
        VaultSwitcher.Visibility = showSwitcher ? Visibility.Visible : Visibility.Collapsed;
    }

    // Reserve a column the width of the system caption buttons (min/max/close) so the
    // centered notebook name sits in the gap between the menu and those buttons, not
    // under them. RightInset is in physical pixels → divide by rasterization scale.
    private void UpdateTitleBarRightInset()
    {
        if (_appWindow?.TitleBar is not { } tb || AppTitleBar.XamlRoot is null) return;
        var scale = AppTitleBar.XamlRoot.RasterizationScale;
        if (scale <= 0) scale = 1;
        TitleBarRightInsetColumn.Width = new GridLength(tb.RightInset / scale);
    }

    private void AppTitleBar_Loaded(object sender, RoutedEventArgs e) => UpdateTitleBarRightInset();

    private void AppTitleBar_SizeChanged(object sender, SizeChangedEventArgs e) => UpdateTitleBarRightInset();

    private static void RevealInExplorer(string path)
    {
        try
        {
            System.Diagnostics.Process.Start("explorer.exe", $"\"{path}\"");
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Failed to reveal in explorer: {Path}", path);
        }
    }

    // --- Pane search (filename quick-open within the current folder) ---
    // Scope is intentionally just filename-in-current-folder for now; full-text /
    // cross-project search is a future decision.

    private void SearchBox_TextChanged(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        if (args.Reason != AutoSuggestionBoxTextChangeReason.UserInput) return;
        if (_fileService.CurrentFolder is null) { sender.ItemsSource = null; return; }

        var query = sender.Text?.Trim() ?? "";
        var files = FlattenFiles(_treeRoots);
        sender.ItemsSource = query.Length == 0
            ? null
            : files.Where(f => f.Name.Contains(query, StringComparison.OrdinalIgnoreCase))
                   .OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
                   .Take(50)
                   .ToList();
    }

    private void SearchBox_SuggestionChosen(AutoSuggestBox sender, AutoSuggestBoxSuggestionChosenEventArgs args)
    {
        if (args.SelectedItem is FileNode node)
            sender.Text = node.Name;
    }

    private void SearchBox_QuerySubmitted(AutoSuggestBox sender, AutoSuggestBoxQuerySubmittedEventArgs args)
    {
        FileNode? target = args.ChosenSuggestion as FileNode;
        if (target is null)
        {
            // Enter pressed without picking a suggestion: open the first match.
            var query = sender.Text?.Trim() ?? "";
            if (query.Length == 0) return;
            target = FlattenFiles(_treeRoots)
                .FirstOrDefault(f => f.Name.Contains(query, StringComparison.OrdinalIgnoreCase));
        }
        if (target is not null && _fileService.ResolveFullPath(target.RelPath) is { } full)
            _ = OpenNoteAsync(full);
    }

    private static IEnumerable<FileNode> FlattenFiles(IEnumerable<FileNode> nodes)
    {
        foreach (var node in nodes)
        {
            if (node.IsDirectory)
            {
                foreach (var child in FlattenFiles(node.Children))
                    yield return child;
            }
            else
            {
                yield return node;
            }
        }
    }

    // The tree/大纲 is its own column (TreePanel). Show/hide just toggles its Visibility (the
    // Auto column collapses to 0). Toggled by the 工作区 nav item / View menu / Ctrl+Shift+E.
    private void SetSidebarVisible(bool visible)
    {
        TreePanel.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
        SidebarToggleMenu.IsChecked = visible;
    }

}
