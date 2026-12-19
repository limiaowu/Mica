using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using System.Runtime.InteropServices;
using Mica.Models;

namespace Mica;

public sealed partial class MainWindow
{
    private readonly ObservableCollection<OutlineItem> _visibleOutline = [];
    private string? _outlineDocument;
    private int _activeHeading = -1;
    private int _visibleActiveHeading = -1;
    private int _outlineFollowRevision;
    private bool _outlineSearchOpen;
    private OutlineItem? _lastOutlineClick;
    private long _lastOutlineClickTime;
    private double _outlineSearchScroll;
    private OutlineItem? _outlineSearchTarget;
    private int _outlineViewRevision;
    private int _outlineLocateRevision;

    private static ScrollViewer? FindOutlineScroller(DependencyObject root)
    {
        if (root is ScrollViewer viewer) return viewer;
        for (int i = 0; i < VisualTreeHelper.GetChildrenCount(root); i++)
            if (FindOutlineScroller(VisualTreeHelper.GetChild(root, i)) is { } child) return child;
        return null;
    }

    [DllImport("user32.dll")]
    private static extern uint GetDoubleClickTime();

    private void UpdateOutlineVisibility()
    {
        OutlineToolbar.Visibility = _outlineMode ? Visibility.Visible : Visibility.Collapsed;
        OutlineSearch.Visibility = _outlineMode && _outlineSearchOpen ? Visibility.Visible : Visibility.Collapsed;
        OutlineList.Visibility = _outlineMode && _visibleOutline.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        OutlineEmptyState.Visibility = _outlineMode && _visibleOutline.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        OutlineEmptyState.Text = _outline.Count == 0 ? "当前文件没有标题" : "没有匹配的标题";
    }

    private void OnOutlineUpdated(IReadOnlyList<OutlineItem> items, string? document)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            if (document is null || EditorTabs.SelectedItem is not TabViewItem { Tag: string selected } ||
                !SameDocument(document, selected)) return;
            bool changed = false;
            if (_outlineDocument != document)
            {
                changed = true;
                _outlineDocument = document;
                _outline.Clear();
                _activeHeading = -1;
                _visibleActiveHeading = -1;
                _outlineSearchTarget = null;
                _outlineSearchScroll = 0;
                _outlineViewRevision++;
                _outlineLocateRevision++;
                OutlineSearch.Text = "";
            }
            // 正文编辑不重建条目；标题编辑保留对应行的展开状态。
            for (int i = 0; i < items.Count; i++)
            {
                var next = items[i];
                if (i >= _outline.Count) { _outline.Add(next); changed = true; }
                else if (_outline[i].Text != next.Text || _outline[i].Level != next.Level)
                {
                    changed = true;
                    next.IsExpanded = _outline[i].IsExpanded;
                    _outline[i] = next;
                }
            }
            while (_outline.Count > items.Count) { _outline.RemoveAt(_outline.Count - 1); changed = true; }
            if (changed) RebuildVisibleOutline();
        });
    }

    private void RebuildVisibleOutline()
    {
        var query = OutlineSearch.Text.Trim();
        // 搜索平铺所有命中，包含被收起的后代；清空搜索即恢复原折叠状态。
        var hierarchy = OutlineHierarchyToggle.IsChecked == true && query.Length == 0;
        var visible = new List<OutlineItem>();
        var ancestors = new Stack<OutlineItem>();
        int hiddenBelowLevel = 7;
        for (int i = 0; i < _outline.Count; i++)
        {
            var item = _outline[i];
            while (ancestors.Count > 0 && ancestors.Peek().Level >= item.Level) ancestors.Pop();
            item.Depth = ancestors.Count;
            item.HasChildren = i + 1 < _outline.Count && _outline[i + 1].Level > item.Level;
            item.ShowHierarchy = hierarchy;
            item.ShowLevel = _settings.OutlineShowLevels;
            item.Refresh();
            ancestors.Push(item);
            if (item.Level <= hiddenBelowLevel) hiddenBelowLevel = 7;
            if (hierarchy && item.Level > hiddenBelowLevel) continue;
            if (query.Length == 0 || item.Text.Contains(query, StringComparison.OrdinalIgnoreCase)) visible.Add(item);
            if (hierarchy && !item.IsExpanded && item.HasChildren) hiddenBelowLevel = item.Level;
        }
        // 先原地删除隐藏子项，再插入新行；不能把所有后续兄弟 Move 到前面后再删尾部，
        // 那会让虚拟列表反复改变锚点，产生先上跳再回来的视觉抖动。
        var keep = visible.ToHashSet();
        for (int i = _visibleOutline.Count - 1; i >= 0; i--)
            if (!keep.Contains(_visibleOutline[i])) _visibleOutline.RemoveAt(i);
        for (int i = 0; i < visible.Count; i++)
            if (i >= _visibleOutline.Count || !ReferenceEquals(_visibleOutline[i], visible[i]))
                _visibleOutline.Insert(i, visible[i]);
        UpdateVisibleActiveHeading();
        OutlineExpandAll.IsEnabled = OutlineCollapseAll.IsEnabled = hierarchy && _outline.Count > 0;
        UpdateOutlineVisibility();
    }

    private int ResolveVisibleActiveHeading()
    {
        if (_activeHeading < 0 || _activeHeading >= _outline.Count) return -1;
        if (_visibleOutline.Contains(_outline[_activeHeading])) return _activeHeading;
        if (OutlineHierarchyToggle.IsChecked != true || OutlineSearch.Text.Length != 0) return -1;
        int level = _outline[_activeHeading].Level;
        for (int i = _activeHeading - 1; i >= 0; i--)
        {
            if (_outline[i].Level >= level) continue;
            if (_visibleOutline.Contains(_outline[i])) return i;
            level = _outline[i].Level;
        }
        return -1;
    }

    private void UpdateVisibleActiveHeading(bool follow = true)
    {
        int next = ResolveVisibleActiveHeading();
        if (next == _visibleActiveHeading &&
            (next < 0 || _outline[next].IsActive)) return;
        if (_visibleActiveHeading >= 0 && _visibleActiveHeading < _outline.Count)
            _outline[_visibleActiveHeading].IsActive = false;
        _visibleActiveHeading = next;
        if (next < 0) { _outlineFollowRevision++; return; }
        var item = _outline[next];
        item.IsActive = true;
        if (follow) ScheduleOutlineFollow(item);
        else _outlineFollowRevision++;
    }

    // 仅在选中行走出侧栏中间的安全区时移动列表；保持前后标题可见，避免每节贴底。
    private void ScheduleOutlineFollow(OutlineItem item)
    {
        int revision = ++_outlineFollowRevision;
        if (_outlineSearchOpen || !_outlineMode) return;
        DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low,
            () => FollowOutlineItem(item, revision, false));
    }

    // 隐藏期间只更新当前标题；目录树切回大纲时，再按同一安全区规则显露它。
    private void FollowCurrentOutlineOnShow()
    {
        int index = ResolveVisibleActiveHeading();
        if (index < 0) return;
        ScheduleOutlineFollow(_outline[index]);
    }

    private void FollowOutlineItem(OutlineItem item, int revision, bool realized)
    {
        if (revision != _outlineFollowRevision || _outlineSearchOpen || !_outlineMode ||
            !_visibleOutline.Contains(item)) return;
        var scroller = FindOutlineScroller(OutlineList);
        if (scroller is null || scroller.ActualHeight <= 0) return;
        if (realized) OutlineList.UpdateLayout();
        if (OutlineList.ContainerFromItem(item) is not FrameworkElement container)
        {
            if (realized) return;
            OutlineList.ScrollIntoView(item, ScrollIntoViewAlignment.Default);
            DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low,
                () => FollowOutlineItem(item, revision, true));
            return;
        }
        var top = container.TransformToVisual(scroller).TransformPoint(new Windows.Foundation.Point()).Y;
        double height = scroller.ActualHeight;
        if (top >= height * 0.18 && top + container.ActualHeight <= height * 0.78) return;
        double target = Math.Clamp(scroller.VerticalOffset + top - height * 0.38, 0, scroller.ScrollableHeight);
        scroller.ChangeView(null, target, null, false);
    }

    private void OnActiveHeadingChanged(int index) => OnActiveHeadingChanged(index, true);

    private void OnActiveHeadingChanged(int index, bool follow)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!follow) _outlineFollowRevision++;
            if (_activeHeading == index && _visibleActiveHeading >= 0 &&
                _visibleActiveHeading < _outline.Count && _outline[_visibleActiveHeading].IsActive) return;
            _activeHeading = index;
            UpdateVisibleActiveHeading(follow);
        });
    }

    private void JumpToOutline(OutlineItem item)
    {
        if (_pendingDocumentLoads > 0 || _editorLoadFailed || _outlineDocument is null ||
            EditorTabs.SelectedItem is not TabViewItem { Tag: string path } || !SameDocument(_outlineDocument, path)) return;
        _outlineLocateRevision++;
        foreach (var row in _outline) row.LocateHighlighted = false;
        if (_outlineSearchOpen) _outlineSearchTarget = item;
        if (OutlineHierarchyToggle.IsChecked == true && !item.IsExpanded && item.HasChildren)
        {
            item.IsExpanded = true;
            // 单击进入这一层，只展示直接子项；更深层级由子项的小三角展开。
            for (int i = item.Index + 1; i < _outline.Count && _outline[i].Level > item.Level; i++)
                _outline[i].IsExpanded = false;
            RebuildVisibleOutline();
        }
        OnActiveHeadingChanged(item.Index, false);
        _ipcRouter.SendNotification("editor.scrollTo", new { index = item.Index });
    }

    private void OutlineList_ItemClick(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is not OutlineItem item) return;
        long now = Environment.TickCount64;
        // 双击没有额外语义：首击已经跳转，第二击不重复启动滚动和高亮。
        if (ReferenceEquals(item, _lastOutlineClick) && now - _lastOutlineClickTime <= GetDoubleClickTime()) return;
        _lastOutlineClick = item;
        _lastOutlineClickTime = now;
        JumpToOutline(item);
    }

    private void OutlineExpander_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: OutlineItem item } && item.HasChildren)
        {
            item.IsExpanded = !item.IsExpanded;
            RebuildVisibleOutline();
        }
    }

    private void OutlineLevels_Click(object sender, RoutedEventArgs e) =>
        _settings.OutlineShowLevels = OutlineLevelsToggle.IsChecked == true;

    private void SyncOutlineLevels()
    {
        OutlineLevelsToggle.IsChecked = _settings.OutlineShowLevels;
        foreach (var item in _outline) item.ShowLevel = _settings.OutlineShowLevels;
    }

    private void OutlineHierarchy_Click(object sender, RoutedEventArgs e)
    {
        _settings.OutlineHierarchy = OutlineHierarchyToggle.IsChecked == true;
        RebuildVisibleOutline();
    }

    private void OutlineExpandAll_Click(object sender, RoutedEventArgs e) => SetOutlineExpanded(true);
    private void OutlineCollapseAll_Click(object sender, RoutedEventArgs e) => SetOutlineExpanded(false);
    private void SetOutlineExpanded(bool expanded)
    {
        foreach (var item in _outline) item.IsExpanded = expanded;
        RebuildVisibleOutline();
    }

    private void OutlineSearch_TextChanged(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        if (args.Reason == AutoSuggestionBoxTextChangeReason.UserInput) _outlineViewRevision++;
        if (OutlineList != null) RebuildVisibleOutline();
    }

    private void OutlineSearch_QuerySubmitted(AutoSuggestBox sender, AutoSuggestBoxQuerySubmittedEventArgs args)
    {
        if (_visibleOutline.FirstOrDefault() is { } item) JumpToOutline(item);
    }

    private void OutlineSearchToggle_Click(object sender, RoutedEventArgs e) => ToggleOutlineSearch();
    private void ToggleOutlineSearch()
    {
        _outlineViewRevision++;
        if (!_outlineSearchOpen)
        {
            _outlineSearchScroll = FindOutlineScroller(OutlineList)?.VerticalOffset ?? 0;
            _outlineSearchTarget = null;
            _outlineSearchOpen = true;
            UpdateOutlineVisibility();
            OutlineSearch.Focus(FocusState.Programmatic);
            return;
        }
        _outlineSearchOpen = false;
        OutlineSearch.Text = "";
        _outlineFollowRevision++; // 关闭搜索应恢复用户此前的侧栏位置，不接管这一帧的自动跟随。
        UpdateOutlineVisibility();
        if (_outlineSearchTarget is { } target && _outline.Contains(target)) RevealOutlineItem(target);
        else
        {
            int revision = ++_outlineViewRevision;
            DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
            {
                if (revision != _outlineViewRevision || _outlineSearchOpen) return;
                OutlineList.UpdateLayout();
                FindOutlineScroller(OutlineList)?.ChangeView(null, _outlineSearchScroll, null, true);
            });
        }
    }

    private void RevealOutlineItem(OutlineItem item)
    {
        int level = item.Level;
        for (int i = item.Index - 1; i >= 0; i--)
            if (_outline[i].Level < level) { _outline[i].IsExpanded = true; level = _outline[i].Level; }
        RebuildVisibleOutline();
        int revision = ++_outlineViewRevision;
        // 等搜索过滤与行高布局提交后再滚动，避免旧列表的高度把目标位置夹回顶部。
        DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
        {
            if (revision != _outlineViewRevision || !_visibleOutline.Contains(item)) return;
            OutlineList.UpdateLayout();
            OutlineList.ScrollIntoView(item, ScrollIntoViewAlignment.Default);
        });
    }

    private async void OutlineLocate_Click(object sender, RoutedEventArgs e) => await LocateOutlineAsync();
    private async Task LocateOutlineAsync()
    {
        if (_pendingDocumentLoads > 0 || _editorLoadFailed || _outlineDocument is null ||
            EditorTabs.SelectedItem is not TabViewItem { Tag: string path } || !SameDocument(_outlineDocument, path)) return;
        var document = _outlineDocument;
        var response = await _ipcRouter.SendRequestAsync("editor.outlineCurrent", new { });
        if (document != _outlineDocument || response is not { } result ||
            !result.TryGetProperty("index", out var value)) return;
        int index = value.GetInt32();
        if (index < 0 || index >= _outline.Count) return;
        OutlineSearch.Text = "";
        var item = _outline[index];
        if (_outlineSearchOpen) _outlineSearchTarget = item;
        RevealOutlineItem(item);
        OnActiveHeadingChanged(index, false);
        int revision = ++_outlineLocateRevision;
        foreach (var row in _outline) row.LocateHighlighted = false;
        item.LocateHighlighted = true;
        await Task.Delay(1400);
        if (revision == _outlineLocateRevision) item.LocateHighlighted = false;
    }

    private void OutlineList_RightTapped(object sender, RightTappedRoutedEventArgs e)
    {
        var anchor = sender as FrameworkElement ?? OutlineList;
        var flyout = new MenuFlyout();
        AddMenuItem(flyout, "定位当前标题", Mica.Controls.FileIcons.Create("locate"), () => _ = LocateOutlineAsync());
        AddMenuItem(flyout, "搜索标题", "\uE721", ToggleOutlineSearch);
        flyout.Items.Add(new MenuFlyoutSeparator());
        DependencyObject? source = e.OriginalSource as DependencyObject;
        while (source != null && source is not ListViewItem && source != OutlineList)
            source = VisualTreeHelper.GetParent(source);
        var container = source as ListViewItem;
        if (container?.Content is OutlineItem item && item.HasChildren && OutlineHierarchyToggle.IsChecked == true)
            AddMenuItem(flyout, item.IsExpanded ? "收起子标题" : "展开子标题",
                Mica.Controls.FileIcons.Create(item.IsExpanded ? "collapse" : "expand"),
                () => { item.IsExpanded = !item.IsExpanded; RebuildVisibleOutline(); });
        AddMenuItem(flyout, "全部展开", Mica.Controls.FileIcons.Create("expand"), () => SetOutlineExpanded(true));
        AddMenuItem(flyout, "全部收起", Mica.Controls.FileIcons.Create("collapse"), () => SetOutlineExpanded(false));
        flyout.Items[^1].IsEnabled = OutlineCollapseAll.IsEnabled;
        flyout.Items[^2].IsEnabled = OutlineExpandAll.IsEnabled;
        flyout.Items.Add(new MenuFlyoutSeparator());
        var views = new MenuFlyoutSubItem { Text = "大纲视图", Icon = new FontIcon { Glyph = "\uE8FD", FontSize = 16 } };
        foreach (bool hierarchy in new[] { true, false })
        {
            var mode = new ToggleMenuFlyoutItem { Text = hierarchy ? "层叠" : "平铺",
                IsChecked = (OutlineHierarchyToggle.IsChecked == true) == hierarchy };
            mode.Click += (_, _) => { OutlineHierarchyToggle.IsChecked = hierarchy; OutlineHierarchy_Click(this, new RoutedEventArgs()); };
            views.Items.Add(mode);
        }
        flyout.Items.Add(views);
        AddMenuItem(flyout, _settings.OutlineShowLevels ? "隐藏标题等级" : "显示标题等级",
            Mica.Controls.FileIcons.Create("headingLevel"), () => _settings.OutlineShowLevels = !_settings.OutlineShowLevels);
        flyout.Items.Add(new MenuFlyoutSeparator());
        AddMenuItem(flyout, "关闭大纲", GlyphOpenPane, () => SetSidebarVisible(false));
        flyout.ShowAt(anchor, e.GetPosition(anchor));
        e.Handled = true;
    }
}
