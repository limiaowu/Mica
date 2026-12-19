using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Mica.Controls;
using Windows.Foundation;
using Microsoft.UI.Text;

namespace Mica.Views;

public sealed partial class PresentationWindow
{
    private readonly ZoomPresetPicker _zoomPresets = new();

    private StackPanel CreateToolbar()
    {
        // 固定方形按钮配合原生悬停说明；参数放入 Flyout，避免窄屏裁掉字段。
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2 };
        AddIconButton(row, FileIcons.Create("outline"), "大纲 (O)", ToggleOutline);
        Separate(row);
        AddTool(row, "pointer", Glyph("\uE962"), "鼠标指针 (V)");
        AddTool(row, "pan", Glyph("\uECE9"), "拖动 (H)，或按住空格 / 中键");
        AddTool(row, "laser", Glyph("\uE7C8"), "激光笔 (L)");
        AddTool(row, "pen", Glyph("\uE76D"), "画笔 (P)");
        AddTool(row, "highlight", Glyph("\uE7E6"), "荧光笔 (I)");
        AddTool(row, "rect", ShapeIcon(false), "矩形 (R)");
        AddTool(row, "ellipse", ShapeIcon(true), "椭圆 (E)");
        Separate(row);

        var colorIcon = Glyph("\uE790");
        var colorBrush = new SolidColorBrush(Windows.UI.Color.FromArgb(255, 229, 57, 53));
        colorIcon.Foreground = colorBrush;
        var colorButton = AddIconButton(row, colorIcon, "批注颜色");
        var palette = new Grid { ColumnSpacing = 6, RowSpacing = 6 };
        for (var i = 0; i < 4; i++) palette.ColumnDefinitions.Add(new ColumnDefinition());
        for (var i = 0; i < 2; i++) palette.RowDefinitions.Add(new RowDefinition());
        var colors = new (string Name, uint Rgb)[] {
            ("红色", 0xE53935), ("橙色", 0xFB8C00), ("黄色", 0xFDD835), ("绿色", 0x43A047),
            ("蓝色", 0x1E88E5), ("紫色", 0x8E24AA), ("黑色", 0x212121), ("白色", 0xFFFFFF)
        };
        var swatches = new List<ToggleButton>();
        var colorFlyout = AttachFlyout(colorButton, palette);
        for (var i = 0; i < colors.Length; i++)
        {
            var (name, rgb) = colors[i];
            var value = Windows.UI.Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb);
            var swatch = new ToggleButton {
                Width = 36, Height = 36, Padding = new Thickness(5), IsChecked = i == 0,
                Content = new Border { Width = 22, Height = 22, CornerRadius = new CornerRadius(3),
                    Background = new SolidColorBrush(value), BorderThickness = new Thickness(1),
                    BorderBrush = new SolidColorBrush(Windows.UI.Color.FromArgb(100, 128, 128, 128)) }
            };
            ToolTipService.SetToolTip(swatch, name); AutomationProperties.SetName(swatch, name);
            swatch.Click += (_, _) => {
                foreach (var choice in swatches) choice.IsChecked = choice == swatch;
                colorBrush.Color = value;
                Send("color", $"#{value.R:X2}{value.G:X2}{value.B:X2}", focusEditor: false);
                colorFlyout.Hide();
            };
            Grid.SetColumn(swatch, i % 4); Grid.SetRow(swatch, i / 4);
            swatches.Add(swatch); palette.Children.Add(swatch);
        }

        var widthButton = AddIconButton(row, WidthIcon(), "画笔粗细");
        var widthPanel = new StackPanel { Width = 240, Spacing = 12 };
        var widthLabel = new TextBlock { Text = "画笔粗细：3 px" };
        var slider = new Slider { Minimum = 1, Maximum = 16, Value = 3, StepFrequency = 1, SnapsTo = SliderSnapsTo.StepValues };
        AutomationProperties.SetName(slider, "画笔粗细");
        slider.ValueChanged += (_, args) =>
        {
            widthLabel.Text = $"画笔粗细：{args.NewValue:0} px";
            Send("width", args.NewValue, focusEditor: false);
        };
        widthPanel.Children.Add(widthLabel); widthPanel.Children.Add(slider);
        AttachFlyout(widthButton, widthPanel);
        Separate(row);
        AddIconButton(row, Glyph("\uE7A7"), "撤销批注 (Ctrl+Z)", () => Send("undo"));
        AddIconButton(row, Glyph("\uE7A6"), "重做批注 (Ctrl+Y)", () => Send("redo"));
        AddIconButton(row, Glyph("\uE74D"), "清空批注 (Delete)，可撤销", () => Send("clear"));
        Separate(row);
        AddIconButton(row, Glyph("\uE71F"), "缩小 (Ctrl+− / Ctrl+滚轮)", () => Send("zoomOut"));
        ToolTipService.SetToolTip(_zoom, "选择缩放比例");
        AutomationProperties.SetName(_zoom, "缩放比例");
        var zoomFlyout = _zoomPresets;
        zoomFlyout.Placement = FlyoutPlacementMode.Top;
        _zoom.Flyout = zoomFlyout;
        TrackFlyout(zoomFlyout);
        zoomFlyout.Opening += (_, _) => _zoomPresets.SetFactor(_zoomFactor);
        _zoomPresets.ZoomSelected += (_, factor) => { Send("zoom", factor, focusEditor: false); zoomFlyout.Hide(); };
        row.Children.Add(_zoom);
        AddIconButton(row, Glyph("\uE8A3"), "放大 (Ctrl++ / Ctrl+滚轮)", () => Send("zoomIn"));
        AddIconButton(row, Glyph("\uE777"), "实际大小 (Ctrl+0)", () => Send("reset"));
        Separate(row);
        AddIconButton(row, Glyph("\uE7F4"), "黑屏 / 恢复 (B)", () => Send("blackout"));
        AddIconButton(row, Glyph("\uE897"), "操作帮助", ShowHelp);
        AddIconButton(row, Glyph("\uE711"), "退出演示 (Esc)", Close);
        return row;
    }

    private static FontIcon Glyph(string glyph) => new() { Glyph = glyph, FontSize = 16 };

    private static PathIcon ShapeIcon(bool ellipse)
    {
        // 16 DIP 外边界与 1 DIP 线宽，实心轮廓相减生成空心形状。
        var ring = new GeometryGroup { FillRule = FillRule.EvenOdd };
        if (ellipse)
        {
            ring.Children.Add(new EllipseGeometry { Center = new Point(8, 6), RadiusX = 8, RadiusY = 6 });
            ring.Children.Add(new EllipseGeometry { Center = new Point(8, 6), RadiusX = 7, RadiusY = 5 });
        }
        else
        {
            ring.Children.Add(new RectangleGeometry { Rect = new Rect(0, 0, 16, 12) });
            ring.Children.Add(new RectangleGeometry { Rect = new Rect(1, 1, 14, 10) });
        }
        return new PathIcon { Data = ring, Width = 16, Height = 12 };
    }

    private static PathIcon WidthIcon()
    {
        // 三条逐渐加粗的横线表示笔画宽度。
        var lines = new GeometryGroup();
        lines.Children.Add(new RectangleGeometry { Rect = new Rect(0, 0, 16, 1) });
        lines.Children.Add(new RectangleGeometry { Rect = new Rect(0, 5, 16, 2) });
        lines.Children.Add(new RectangleGeometry { Rect = new Rect(0, 11, 16, 4) });
        return new PathIcon { Data = lines, Width = 16, Height = 15 };
    }

    private static Button AddIconButton(StackPanel row, IconElement icon, string tip, Action? action = null)
    {
        var button = new Button { Content = icon, Width = 32, Height = 32, Padding = new Thickness(0), HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        ToolTipService.SetToolTip(button, tip); AutomationProperties.SetName(button, tip);
        if (action is not null) button.Click += (_, _) => action();
        row.Children.Add(button);
        return button;
    }

    private void AddTool(StackPanel row, string tool, IconElement icon, string tip)
    {
        var button = new ToggleButton { Content = icon, Width = 32, Height = 32, Padding = new Thickness(0), HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        ToolTipService.SetToolTip(button, tip); AutomationProperties.SetName(button, tip);
        button.Click += (_, _) => Send("tool", tool);
        row.Children.Add(button); _tools[tool] = button;
    }

    private static void Separate(StackPanel row) => row.Children.Add(new Border
    {
        Width = 1, Height = 20, Margin = new Thickness(5, 0, 5, 0), VerticalAlignment = VerticalAlignment.Center,
        Background = new SolidColorBrush(Windows.UI.Color.FromArgb(70, 128, 128, 128))
    });

    private Flyout AttachFlyout(Button button, FrameworkElement content)
    {
        var flyout = new Flyout { Content = content, Placement = FlyoutPlacementMode.Top };
        TrackFlyout(flyout);
        button.Flyout = flyout;
        return flyout;
    }

    private void TrackFlyout(FlyoutBase flyout)
    {
        flyout.Opening += (_, _) => _toolbarPopupOpen = true;
        flyout.Closed += (_, _) =>
        {
            _toolbarPopupOpen = false;
            if (!_closed) _web.Focus(FocusState.Programmatic);
        };
    }

    private void UpdatePresentationZoom(double factor)
    {
        _zoomFactor = factor;
        _zoom.Content = $"{Math.Round(factor * 100)}%";
        _zoomPresets.SetFactor(factor);
    }

    private async void ShowHelp()
    {
        var sections = new StackPanel { Spacing = 20 };
        AddHelpSection(sections, "浏览与定位", [
            ("大纲", "O"), ("滚动", "滚轮 / ↑ ↓"), ("翻动一屏", "PageUp / PageDown"),
            ("文首 / 文末", "Home / End"), ("缩放", "Ctrl+滚轮 / Ctrl+加减"),
            ("实际大小", "Ctrl+0"), ("平移", "空格+拖动 / 中键")]);
        AddHelpSection(sections, "标注工具", [
            ("鼠标指针 / 拖动", "V / H"), ("激光笔", "L"), ("画笔 / 荧光笔", "P / I"),
            ("矩形 / 椭圆", "R / E"), ("颜色 / 粗细", "工具条中的颜色和粗细按钮")]);
        AddHelpSection(sections, "批注操作", [
            ("撤销 / 重做", "Ctrl+Z / Ctrl+Y"), ("清空（可撤销）", "Delete")]);
        AddHelpSection(sections, "演示控制", [
            ("工具条", "T / 鼠标移到底部"), ("黑屏 / 恢复", "B"), ("退出", "Esc")]);
        sections.Children.Add(new TextBlock { Text = "批注仅在本次演示中保留，不修改笔记。", TextWrapping = TextWrapping.Wrap });
        var dialog = new ContentDialog
        {
            Title = "演示操作", CloseButtonText = "继续演示", XamlRoot = _root.XamlRoot,
            Content = new ScrollViewer { Content = sections, MaxHeight = 480, Width = 420, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }
        };
        await dialog.ShowAsync();
        if (!_closed) _web.Focus(FocusState.Programmatic);
    }

    private static void AddHelpSection(StackPanel panel, string title, (string Action, string Keys)[] items)
    {
        var section = new StackPanel { Spacing = 8 };
        section.Children.Add(new TextBlock { Text = title, FontWeight = FontWeights.SemiBold, FontSize = 16 });
        var grid = new Grid { RowSpacing = 8, ColumnSpacing = 16 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(140) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        for (var i = 0; i < items.Length; i++)
        {
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var action = new TextBlock { Text = items[i].Action, TextWrapping = TextWrapping.Wrap };
            var keys = new TextBlock { Text = items[i].Keys, TextWrapping = TextWrapping.Wrap };
            Grid.SetRow(action, i); Grid.SetRow(keys, i); Grid.SetColumn(keys, 1);
            grid.Children.Add(action); grid.Children.Add(keys);
        }
        section.Children.Add(grid); panel.Children.Add(section);
    }
}
