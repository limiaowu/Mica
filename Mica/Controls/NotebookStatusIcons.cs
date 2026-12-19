using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Mica.Models;

namespace Mica.Controls;

// 大卡片、小卡片和详细列表共用状态图标，未出现的状态不占位置。
public sealed class NotebookStatusIcons : StackPanel
{
    public static readonly DependencyProperty NotebookProperty = DependencyProperty.Register(nameof(Notebook), typeof(object), typeof(NotebookStatusIcons),
        new PropertyMetadata(null, (sender, _) => ((NotebookStatusIcons)sender).Observe()));
    public object? Notebook { get => GetValue(NotebookProperty); set => SetValue(NotebookProperty, value); }
    public static readonly DependencyProperty IconForegroundProperty = DependencyProperty.Register(nameof(IconForeground), typeof(Brush), typeof(NotebookStatusIcons),
        new PropertyMetadata(null, (sender, _) => ((NotebookStatusIcons)sender).Refresh()));
    public Brush? IconForeground { get => (Brush?)GetValue(IconForegroundProperty); set => SetValue(IconForegroundProperty, value); }
    private Notebook? _observed;
    private readonly IconElement _star = FileIcons.Create("starFilled");
    private readonly IconElement _current = FileIcons.Create("openNotebook");
    private readonly IconElement _missing = new FontIcon { Glyph = "\uE7BA", FontSize = 16 };

    public NotebookStatusIcons()
    {
        Orientation = Orientation.Horizontal; Spacing = 8;
        Add(_star, "已星标"); Add(_current, "当前工作区"); Add(_missing, "路径不可用");
        Loaded += (_, _) => Observe();
        Unloaded += (_, _) => { if (_observed is not null) _observed.PropertyChanged -= Changed; _observed = null; };
        Refresh();
    }

    private void Add(IconElement icon, string description)
    {
        icon.Width = icon.Height = 16;
        ToolTipService.SetToolTip(icon, description);
        AutomationProperties.SetName(icon, description);
        Children.Add(icon);
    }

    private void Observe()
    {
        if (_observed is not null) _observed.PropertyChanged -= Changed;
        _observed = IsLoaded ? Notebook as Notebook : null;
        if (_observed is not null) _observed.PropertyChanged += Changed;
        Refresh();
    }
    private void Changed(object? sender, PropertyChangedEventArgs args) => Refresh();
    private void Refresh()
    {
        var model = Notebook as Notebook;
        // 透明度由调用处的 ThemeResource 决定，主题切换由 XAML 更新，避免订阅 UWP 辅助功能事件。
        if (IconForeground is { } foreground) { _star.Foreground = foreground; _current.Foreground = foreground; _missing.Foreground = foreground; }
        _star.Visibility = model?.IsStarred == true ? Visibility.Visible : Visibility.Collapsed;
        _current.Visibility = model?.IsCurrentWorkspace == true ? Visibility.Visible : Visibility.Collapsed;
        _missing.Visibility = model?.PathAvailable == false ? Visibility.Visible : Visibility.Collapsed;
        Visibility = model is not null && (model.IsStarred || model.IsCurrentWorkspace || model.PathAvailable == false) ? Visibility.Visible : Visibility.Collapsed;
    }
}
