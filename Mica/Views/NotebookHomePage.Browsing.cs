using System.Collections.ObjectModel;
using System.ComponentModel;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;
using Mica.Models;
using Mica.Services;
using Serilog;

namespace Mica.Views;

public sealed partial class NotebookHomePage
{
    // 三种视图共享稳定的投影集合，各排序的拖动结果单独保存在设置中。
    private readonly ObservableCollection<Notebook> _visibleNotebooks = [];
    private readonly HashSet<Notebook> _observedNotebooks = [];
    private CancellationTokenSource? _statsCancellation;
    private bool _browseReady, _queued, _updatingPresentation, _dragging;
    private sealed record NotebookDrag(int SortMode, int ViewMode, Notebook[] FullOrder, Notebook[] VisibleOrder);
    private NotebookDrag? _drag;
    private int _viewMode;
    private int _sortMode;
    private bool _starredOnly;
    private ListViewBase CurrentList => _viewMode == 2 ? NotebookDetails : NotebookGrid;

    private void InitializeBrowsing()
    {
        _browseReady = true;
        ObserveNotebooks();
        _settings.Notebooks.CollectionChanged += (_, _) =>
        {
            _drag = null; // 注册表变化时放弃旧拖动快照。
            ObserveNotebooks(); RefreshPresentation();
            if (Visibility == Visibility.Visible) _ = RefreshStatisticsAsync(false);
        };
        _settings.NavigationEntriesChanged += () => DispatcherQueue.TryEnqueue(RefreshPresentation);
        App.Services.GetRequiredService<FileService>().FolderChanged += (_, _) => DispatcherQueue.TryEnqueue(RefreshPresentation);
        RegisterPropertyChangedCallback(VisibilityProperty, (_, _) =>
        {
            if (Visibility != Visibility.Visible) { _statsCancellation?.Cancel(); _cardClickTimer.Stop(); _pendingClickNotebook = null; _dragging = false; _drag = null; }
        });
        Unloaded += (_, _) => _statsCancellation?.Cancel();
        ApplyView(_settings.NotebookViewMode);
        SyncBrowseMenu();
        RebuildVisible();
    }

    private void ObserveNotebooks()
    {
        foreach (var old in _observedNotebooks.Where(n => !_settings.Notebooks.Contains(n)).ToArray())
        { old.PropertyChanged -= OnNotebookPropertyChanged; _observedNotebooks.Remove(old); }
        foreach (var notebook in _settings.Notebooks)
            if (_observedNotebooks.Add(notebook)) notebook.PropertyChanged += OnNotebookPropertyChanged;
    }

    private void OnNotebookPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (_updatingPresentation || _queued) return;
        _queued = true;
        DispatcherQueue.TryEnqueue(() => { _queued = false; RebuildVisible(); });
    }

    private void RefreshPresentation()
    {
        if (!_browseReady) return;
        _updatingPresentation = true;
        try
        {
            var folder = App.Services.GetRequiredService<FileService>().CurrentFolder;
            foreach (var notebook in _settings.Notebooks)
                notebook.UpdatePresentation(_settings.IsStarred(notebook.Path), folder is not null &&
                    string.Equals(Path.TrimEndingDirectorySeparator(notebook.Path), Path.TrimEndingDirectorySeparator(folder), StringComparison.OrdinalIgnoreCase));
        }
        finally { _updatingPresentation = false; }
        RebuildVisible();
    }

    private Notebook[] GetOrderedNotebooks()
    {
        var notebooks = _settings.Notebooks;
        var ordered = (_sortMode switch
        {
            1 => notebooks.OrderBy(n => n.Name, StringComparer.CurrentCultureIgnoreCase),
            2 => notebooks.OrderByDescending(n => n.LastOpened),
            _ => notebooks.OrderByDescending(n => n.CreatedAt),
        }).ToArray();
        var saved = _settings.GetNotebookSortOrder(_sortMode);
        if (saved.Count == 0) return ordered;

        // 新笔记本留在默认排序给它的位置，已拖过的笔记本在原有槽位内恢复相对顺序。
        var byId = new Dictionary<string, Notebook>(StringComparer.Ordinal);
        foreach (var notebook in ordered)
            if (string.IsNullOrEmpty(notebook.Id) || !byId.TryAdd(notebook.Id, notebook)) return ordered;
        var knownIds = saved.Where(id => id is not null && byId.ContainsKey(id)).Distinct().ToArray();
        var known = knownIds.ToHashSet();
        var next = 0;
        for (var i = 0; i < ordered.Length; i++)
            if (known.Contains(ordered[i].Id)) ordered[i] = byId[knownIds[next++]];
        return ordered;
    }

    private IEnumerable<Notebook> FilterNotebooks(IEnumerable<Notebook> items)
    {
        var query = SearchBox.Text.Trim();
        return items.Where(n => (!_starredOnly || n.IsStarred) && (query.Length == 0
            || n.Name.Contains(query, StringComparison.CurrentCultureIgnoreCase)
            || n.Description.Contains(query, StringComparison.CurrentCultureIgnoreCase)
            || n.Path.Contains(query, StringComparison.CurrentCultureIgnoreCase)));
    }

    private void RebuildVisible()
    {
        if (!_browseReady || _dragging) return;
        var desired = FilterNotebooks(GetOrderedNotebooks()).ToArray();
        var keep = desired.ToHashSet();
        for (var i = _visibleNotebooks.Count - 1; i >= 0; i--) if (!keep.Contains(_visibleNotebooks[i])) _visibleNotebooks.RemoveAt(i);
        for (var i = 0; i < desired.Length; i++)
        {
            var existing = _visibleNotebooks.IndexOf(desired[i]);
            if (existing < 0) _visibleNotebooks.Insert(i, desired[i]);
            else if (existing != i) _visibleNotebooks.Move(existing, i);
        }
        NotebookEmptyState.Visibility = desired.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        EmptyStateText.Text = _settings.Notebooks.Count == 0 ? "还没有笔记本" : "没有匹配的笔记本";
        UpdateBrowseBehavior();
    }

    private async Task RefreshStatisticsAsync(bool force)
    {
        _statsCancellation?.Cancel(); _statsCancellation?.Dispose();
        var cancel = _statsCancellation = new CancellationTokenSource();
        var token = cancel.Token;
        try
        {
            await Task.WhenAll(_settings.Notebooks.ToArray().Select(async notebook =>
            {
                var root = notebook.Path;
                var info = await NotebookInfoService.GetAsync(root, force, token);
                if (token.IsCancellationRequested || notebook.Path != root || !_settings.Notebooks.Contains(notebook)) return;
                notebook.UpdateStatistics(info.Notes, info.Available, info.Partial);
            }));
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { Log.Warning(ex, "Could not refresh notebook information"); }
    }

    private void SearchBox_TextChanged(object sender, TextChangedEventArgs e) { if (_browseReady) { _drag = null; _cardClickTimer.Stop(); _pendingClickNotebook = null; RebuildVisible(); } }
    private void OnRefreshNotebooks(object sender, RoutedEventArgs e) { RefreshPresentation(); _ = RefreshStatisticsAsync(true); }

    private void BrowseOptions_Opening(object sender, object e) => SyncBrowseMenu();
    private void OnlyStarred_Click(object sender, RoutedEventArgs e)
    {
        _starredOnly = OnlyStarredItem.IsChecked;
        BrowseChanged();
    }
    private void SortOption_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement item || !int.TryParse(item.Tag?.ToString(), out var mode)) return;
        mode = Math.Clamp(mode, 0, 2);
        if (mode == _sortMode) _settings.SetNotebookSortOrder(mode, null);
        _sortMode = mode;
        BrowseChanged();
    }
    private void ViewOption_Click(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement item && int.TryParse(item.Tag?.ToString(), out var mode)) ApplyView(mode);
        SyncBrowseMenu();
    }
    private void OnColumnSort(object sender, RoutedEventArgs e) => SortOption_Click(sender, e);
    private void BrowseChanged()
    {
        _drag = null;
        _cardClickTimer.Stop(); _pendingClickNotebook = null;
        SyncBrowseMenu(); RebuildVisible();
    }
    private void SyncBrowseMenu()
    {
        OnlyStarredItem.IsChecked = _starredOnly;
        CreatedSortItem.IsChecked = _sortMode == 0; NameSortItem.IsChecked = _sortMode == 1; RecentSortItem.IsChecked = _sortMode == 2;
        LargeViewItem.IsChecked = _viewMode == 0; CompactViewItem.IsChecked = _viewMode == 1; DetailsViewItem.IsChecked = _viewMode == 2;
        var sort = _sortMode switch { 1 => NameSortItem.Text, 2 => RecentSortItem.Text, _ => CreatedSortItem.Text };
        var view = _viewMode switch { 1 => CompactViewItem.Text, 2 => DetailsViewItem.Text, _ => LargeViewItem.Text };
        BrowseOptionsSummary.Text = $"{(_starredOnly ? "⭐ / " : "")}{sort} / {view}";
        var description = $"{(_starredOnly ? "只看星标" : "全部笔记本")} · {sort} · {view}";
        if (_settings.GetNotebookSortOrder(_sortMode).Count > 0)
            description += "\n已拖动调整顺序。再次选择当前排序可恢复自动顺序。";
        ToolTipService.SetToolTip(BrowseOptionsButton, description);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(BrowseOptionsButton, $"筛选与显示，{description}");
    }
    private void Toolbar_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (ToolbarLayout is not null) ToolbarLayout.Width = Math.Max(920, e.NewSize.Width);
    }

    private void ApplyView(int mode)
    {
        _drag = null;
        _cardClickTimer.Stop(); _pendingClickNotebook = null;
        var selected = CurrentList.SelectedItems.OfType<Notebook>().ToArray();
        ClearViewSelection(NotebookGrid); ClearViewSelection(NotebookDetails);
        _viewMode = Math.Clamp(mode, 0, 2);
        NotebookGrid.ItemTemplate = (DataTemplate)Resources[_viewMode == 1 ? "CompactCardTemplate" : "LargeCardTemplate"];
        NotebookGrid.Visibility = _viewMode == 2 ? Visibility.Collapsed : Visibility.Visible;
        NotebookDetails.Visibility = _viewMode == 2 ? Visibility.Visible : Visibility.Collapsed;
        _settings.NotebookViewMode = _viewMode;
        UpdateBrowseBehavior();
        if (_multiSelect) foreach (var notebook in selected) if (_visibleNotebooks.Contains(notebook)) CurrentList.SelectedItems.Add(notebook);
    }

    private static void ClearViewSelection(ListViewBase list)
    {
        // SelectionMode=None/Single 的 SelectedItems 不能直接修改，空集合调用 Clear 也会抛 COMException。
        // 首次初始化正是 None；多选模式才通过官方可写集合清空，单选使用 SelectedIndex。
        if (list.SelectionMode is ListViewSelectionMode.Multiple or ListViewSelectionMode.Extended)
        {
            if (list.SelectedItems.Count > 0) list.SelectedItems.Clear();
        }
        else if (list.SelectedIndex >= 0) list.SelectedIndex = -1;
    }

    private void UpdateBrowseBehavior()
    {
        if (!_browseReady) return;
        var canReorder = !_multiSelect && _visibleNotebooks.Count > 1;
        foreach (var list in new ListViewBase[] { NotebookGrid, NotebookDetails })
        {
            list.SelectionMode = _multiSelect ? ListViewSelectionMode.Multiple : ListViewSelectionMode.None;
            list.CanReorderItems = list.CanDragItems = list.AllowDrop = canReorder;
        }
        OnNotebookSelectionChanged(this, null!);
    }

    private void OnNotebookSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!_browseReady) return;
        MaintainSelectedButton.IsEnabled = DeleteSelectedButton.IsEnabled = CurrentList.SelectedItems.Count > 0;
    }

    private void PersistVisibleOrder()
    {
        var drag = _drag;
        _drag = null;
        _dragging = false;
        if (drag is not null && !_multiSelect && drag.SortMode == _sortMode && drag.ViewMode == _viewMode
            && _visibleNotebooks.Count == drag.VisibleOrder.Length
            && _visibleNotebooks.ToHashSet().SetEquals(drag.VisibleOrder)
            && FilterNotebooks(drag.FullOrder).SequenceEqual(drag.VisibleOrder)
            && !_visibleNotebooks.SequenceEqual(drag.VisibleOrder))
        {
            // 筛选下只替换可见项占据的槽位，隐藏项留在原位置。
            var visible = drag.VisibleOrder.ToHashSet();
            var next = 0;
            var order = drag.FullOrder.Select(n => visible.Contains(n) ? _visibleNotebooks[next++].Id : n.Id).ToList();
            _settings.SetNotebookSortOrder(_sortMode, order);
        }
        SyncBrowseMenu();
        RebuildVisible();
    }

    private void OnNotebookDragStarting(object sender, DragItemsStartingEventArgs e)
    {
        _cardClickTimer.Stop();
        _pendingClickNotebook = null;
        _dragging = true;
        _drag = new NotebookDrag(_sortMode, _viewMode, GetOrderedNotebooks(), _visibleNotebooks.ToArray());
    }

    private void OnNotebookKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter || FocusManager.GetFocusedElement(XamlRoot) is not FrameworkElement { DataContext: Notebook notebook }) return;
        _cardClickTimer.Stop(); _pendingClickNotebook = null;
        e.Handled = true;
        ActivateRequested?.Invoke(notebook);
    }

}
