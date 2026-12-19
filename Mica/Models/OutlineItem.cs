using System.ComponentModel;
using Microsoft.UI.Xaml;

namespace Mica.Models;

// 大纲的文档顺序与可见行分离：搜索、收起不能改变跳转序号。
public sealed class OutlineItem : INotifyPropertyChanged
{
    public required int Level { get; init; }
    public required string Text { get; init; }
    public required int Index { get; init; }
    public string LevelLabel => $"H{Level}";
    public string DisplayText => string.IsNullOrWhiteSpace(Text) ? "（空标题）" : Text;
    public bool IsExpanded { get; set; } = true;
    public bool HasChildren { get; set; }
    public int Depth { get; set; }
    public bool ShowHierarchy { get; set; }
    private bool _active;
    public bool IsActive
    {
        get => _active;
        set { if (_active == value) return; _active = value; Changed(nameof(ActiveVisibility)); }
    }
    private bool _locateHighlighted;
    public bool LocateHighlighted
    {
        get => _locateHighlighted;
        set { if (_locateHighlighted == value) return; _locateHighlighted = value; Changed(nameof(LocateVisibility)); }
    }
    public Visibility LocateVisibility => LocateHighlighted ? Visibility.Visible : Visibility.Collapsed;
    private bool _showLevel;
    public bool ShowLevel
    {
        get => _showLevel;
        set { if (_showLevel == value) return; _showLevel = value; Changed(nameof(LevelVisibility)); }
    }
    public Visibility LevelVisibility => ShowLevel ? Visibility.Visible : Visibility.Collapsed;
    public Thickness Indent => new(ShowHierarchy ? Depth * 12 : (Level - 1) * 8, 2, 4, 2);
    public Visibility ExpanderVisibility => ShowHierarchy ? Visibility.Visible : Visibility.Collapsed;
    public double ExpanderOpacity => HasChildren ? 1 : 0;
    public string Chevron => IsExpanded ? "\uE70D" : "\uE76C";
    public string ExpandLabel => IsExpanded ? "收起子标题" : "展开子标题";
    public Visibility ActiveVisibility => IsActive ? Visibility.Visible : Visibility.Collapsed;
    public event PropertyChangedEventHandler? PropertyChanged;
    private void Changed(string name) => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
    private (bool expanded, bool children, int depth, bool hierarchy)? _lastLayout;
    public void Refresh()
    {
        var previous = _lastLayout;
        _lastLayout = (IsExpanded, HasChildren, Depth, ShowHierarchy);
        if (previous is not { } old || old.depth != Depth || old.hierarchy != ShowHierarchy)
        {
            Changed(nameof(Indent));
            Changed(nameof(ExpanderVisibility));
        }
        if (previous is not { } oldChildren || oldChildren.children != HasChildren)
        {
            Changed(nameof(HasChildren));
            Changed(nameof(ExpanderOpacity));
        }
        if (previous is not { } oldExpanded || oldExpanded.expanded != IsExpanded)
        {
            Changed(nameof(Chevron));
            Changed(nameof(ExpandLabel));
        }
    }
}
