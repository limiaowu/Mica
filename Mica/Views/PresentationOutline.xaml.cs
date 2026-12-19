using System.Collections.ObjectModel;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Controls;
using Mica.Models;
using Mica.Services;
using Microsoft.Extensions.DependencyInjection;

namespace Mica.Views;

// 演示只持有标题数据，模板负责控件生命周期；文档序号与可见行始终分离。
public sealed partial class PresentationOutline : UserControl
{
    private readonly List<OutlineItem> _items = [];
    private readonly ObservableCollection<OutlineItem> _visible = [];
    private readonly Button _expandAll;
    private readonly Button _collapseAll;
    private int _active = -1;
    private int _locateRevision;
    private bool _hierarchy = true;
    private readonly SettingsService _settings = App.Services.GetRequiredService<SettingsService>();
    private readonly Microsoft.UI.Xaml.Controls.Primitives.ToggleButton _levels = new();
    public event EventHandler<int>? HeadingRequested;
    public event EventHandler? CloseRequested;

    public PresentationOutline()
    {
        InitializeComponent();
        OutlineList.ItemsSource = _visible;
        _levels.Content = FileIcons.Create("headingLevel");
        _levels.Width = 32; _levels.Height = 32; _levels.Padding = new Thickness(0);
        _levels.BorderThickness = new Thickness(0);
        _levels.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Transparent);
        ToolTipService.SetToolTip(_levels, "显示标题等级");
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_levels, "显示标题等级");
        _levels.Click += (_, _) => _settings.OutlineShowLevels = _levels.IsChecked == true;
        Toolbar.Children.Add(_levels);
        Loaded += (_, _) => { _settings.OutlineLevelsChanged += SyncLevels; SyncLevels(); };
        Unloaded += (_, _) => _settings.OutlineLevelsChanged -= SyncLevels;
        SyncLevels();
        _expandAll = AddTool(FileIcons.Create("expand"), "全部展开", () => ExpandAll(true));
        _expandAll.IsEnabled = false;
        _collapseAll = AddTool(FileIcons.Create("collapse"), "全部收起", () => ExpandAll(false));
        _collapseAll.IsEnabled = false;
        AddTool(FileIcons.Create("locate"), "定位当前标题（不滚动正文）", Locate);
        AddTool(new FontIcon { Glyph = "\uE721", FontSize = 16 }, "搜索标题", () => {
            Search.Visibility = Search.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
            if (Search.Visibility == Visibility.Visible) Search.Focus(FocusState.Programmatic);
            else Search.Text = "";
        });
    }

    private void SyncLevels()
    {
        _levels.IsChecked = _settings.OutlineShowLevels;
        foreach (var item in _items) item.ShowLevel = _settings.OutlineShowLevels;
    }

    private Button AddTool(IconElement icon, string label, Action action)
    {
        var button = new Button { Content = icon, Width = 32, Height = 32, Padding = new Thickness(0),
            BorderThickness = new Thickness(0), Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Transparent) };
        ToolTipService.SetToolTip(button, label);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, label);
        button.Click += (_, _) => action();
        Toolbar.Children.Add(button);
        return button;
    }

    public void LoadHeadings(JsonElement items)
    {
        _items.Clear(); _active = -1;
        foreach (var item in items.EnumerateArray())
            _items.Add(new OutlineItem { Index = item.GetProperty("index").GetInt32(),
                Level = item.GetProperty("level").GetInt32(), Text = item.GetProperty("text").GetString() ?? "" });
        Rebuild();
    }

    public void SetActive(int index)
    {
        _active = index;
        foreach (var item in _items) item.IsActive = item.Index == index;
    }

    private void Rebuild()
    {
        var query = Search.Text.Trim();
        var hierarchy = _hierarchy && query.Length == 0;
        var visible = new List<OutlineItem>();
        var ancestors = new Stack<OutlineItem>();
        int hiddenBelow = 7;
        for (int i = 0; i < _items.Count; i++)
        {
            var item = _items[i];
            while (ancestors.Count > 0 && ancestors.Peek().Level >= item.Level) ancestors.Pop();
            item.Depth = ancestors.Count;
            item.HasChildren = i + 1 < _items.Count && _items[i + 1].Level > item.Level;
            item.ShowHierarchy = hierarchy;
            item.ShowLevel = _settings.OutlineShowLevels;
            item.Refresh(); ancestors.Push(item);
            if (item.Level <= hiddenBelow) hiddenBelow = 7;
            if (hierarchy && item.Level > hiddenBelow) continue;
            if (query.Length == 0 || item.Text.Contains(query, StringComparison.OrdinalIgnoreCase)) visible.Add(item);
            if (hierarchy && item.HasChildren && !item.IsExpanded) hiddenBelow = item.Level;
        }
        var keep = visible.ToHashSet();
        for (int i = _visible.Count - 1; i >= 0; i--) if (!keep.Contains(_visible[i])) _visible.RemoveAt(i);
        for (int i = 0; i < visible.Count; i++)
            if (i >= _visible.Count || !ReferenceEquals(_visible[i], visible[i])) _visible.Insert(i, visible[i]);
        // 与工作区一致：平铺、搜索过滤或空大纲时不提供展开/收起。
        _expandAll.IsEnabled = _collapseAll.IsEnabled = hierarchy && _items.Count > 0;
        Empty.Visibility = visible.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        Empty.Text = _items.Count == 0 ? "当前文档没有标题" : "没有匹配的标题";
    }

    private void Hierarchy_Click(object sender, RoutedEventArgs e)
    {
        _hierarchy = HierarchyToggle.IsChecked == true;
        Rebuild();
    }

    private void ExpandAll(bool value)
    {
        if (!_hierarchy || Search.Text.Trim().Length > 0 || _items.Count == 0) return;
        foreach (var item in _items) item.IsExpanded = value;
        Rebuild();
    }
    private void OutlineExpander_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: OutlineItem item }) { item.IsExpanded = !item.IsExpanded; Rebuild(); }
    }
    private void Jump(OutlineItem item)
    {
        if (_hierarchy && item.HasChildren && !item.IsExpanded) {
            item.IsExpanded = true;
            for (int i = item.Index + 1; i < _items.Count && _items[i].Level > item.Level; i++) _items[i].IsExpanded = false;
            Rebuild();
        }
        SetActive(item.Index);
        HeadingRequested?.Invoke(this, item.Index);
    }
    private void OutlineList_ItemClick(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is OutlineItem item) Jump(item);
    }
    private async void Locate()
    {
        var item = _items.FirstOrDefault(row => row.Index == _active);
        if (item is null) return;
        Search.Text = "";
        int level = item.Level;
        for (int i = item.Index - 1; i >= 0; i--)
            if (_items[i].Level < level) { _items[i].IsExpanded = true; level = _items[i].Level; }
        Rebuild();
        OutlineList.UpdateLayout();
        OutlineList.ScrollIntoView(item);
        foreach (var row in _items) row.LocateHighlighted = false;
        item.LocateHighlighted = true;
        int revision = ++_locateRevision;
        await Task.Delay(1400);
        if (revision == _locateRevision) item.LocateHighlighted = false;
    }
    private void Search_Changed(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        if (OutlineList != null) Rebuild();
    }
    private void Search_Submitted(AutoSuggestBox sender, AutoSuggestBoxQuerySubmittedEventArgs args)
    {
        if (_visible.FirstOrDefault() is { } item) Jump(item);
    }
    private void Close_Click(object sender, RoutedEventArgs e) => CloseRequested?.Invoke(this, EventArgs.Empty);
}
