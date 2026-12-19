using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Mica.IPC.Handlers;
using Mica.Services;
using Windows.Foundation;

namespace Mica;

public sealed partial class MainWindow
{
    private Flyout? _inlineColorFlyout;
    private int? _inlineColorContext;

    private void RefreshFormattingBackgrounds()
    {
        var resources = Application.Current.Resources.MergedDictionaries
            .First(dictionary => dictionary.Source?.OriginalString.EndsWith("EditorFormattingResources.xaml", StringComparison.Ordinal) == true);
        foreach (var dark in new[] { false, true })
        {
            var dictionary = (ResourceDictionary)resources.ThemeDictionaries[dark ? "Default" : "Light"];
            var color = dark ? Windows.UI.Color.FromArgb(255, 44, 44, 44) : Microsoft.UI.Colors.White;
            // 主题包使用已有主题底色；默认主题使用更浅的白色。两边均保持原画刷实例。
            foreach (var (key, opacity) in new[] {
                ("EditorToolbarBackground", 1 - _settings.EditorToolbarTransparency / 100.0),
                ("EditorMenuBackground", _settings.EditorUseAcrylicMenus ? 0.0 : 1.0),
                ("EditorParameterPanelBackground", 1.0) })
            {
                var brush = (SolidColorBrush)dictionary[key];
                brush.Color = color;
                // 菜单选择实色或完全露出原生底材；工具条单独控制背景透明度。
                brush.Opacity = opacity;
            }
        }
        // 高对比度保留系统色和不透明背景。
    }

    private AppBarButton? FormattingButton(string id, Action<string> run, Func<Flyout>? colorFlyout = null, bool hasSelection = true)
    {
        var entry = EditorCommandCatalog.Find(id);
        if (entry is null) return null;
        if (id == "colors" && colorFlyout is not null)
            return new AppBarButton { Label = entry.Label, Icon = EditorCommandCatalog.CreateIcon(id), Flyout = colorFlyout(), IsEnabled = true };
        return EditorAction(entry.Label, EditorCommandCatalog.CreateIcon(id), () => run(id), id is not ("cut" or "copy") || hasSelection);
    }

    private Flyout InlineColorPalette(int id, Action? closeOwner = null)
    {
        var flyout = Unbounded(new Flyout { FlyoutPresenterStyle = (Style)Application.Current.Resources["EditorInlineColorPresenterStyle"] });
        var panel = new StackPanel { Spacing = 12 };
        // 同一上下文同时提供字色与高亮；更改时仅更新所点属性，另一种颜色原样保留。
        foreach (var property in new[] { "foreground", "background" })
        {
            var section = new StackPanel { Spacing = 6 };
            section.Children.Add(new TextBlock { Text = property == "background" ? "高亮" : "字色", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, Margin = new Thickness(4, 0, 4, 0) });
            var palette = BuildColorFlyout(property, property == "background" ? BgSwatches : TextSwatches,
                property == "background", property == "background" ? "清除高亮" : "自动字色", value =>
                {
                    closeOwner?.Invoke();
                    flyout.Hide();
                    _ipcRouter.SendNotification("editor.contextCommand", new { id, command = property, value });
                });
            var content = (FrameworkElement)palette.Content;
            palette.Content = null;
            section.Children.Add(content);
            panel.Children.Add(section);
        }
        flyout.Content = panel;
        return flyout;
    }

    private void ShowInlineColorPicker(TextMenuHandler.TextMenuInfo info)
    {
        CloseAutomaticFormatting();
        _editorContextFlyout?.Hide();
        _inlineColorFlyout?.Hide();
        var flyout = InlineColorPalette(info.Id, CloseAutomaticFormatting);
        if (info.Auto)
        {
            var content = (FrameworkElement)flyout.Content;
            flyout.Content = null;
            ShowAutomaticFormatting(content, info.Id, info.X, info.Y);
            return;
        }
        _inlineColorFlyout = flyout; _inlineColorContext = info.Id;
        flyout.Closed += (_, _) =>
        {
            _ipcRouter.SendNotification("editor.contextClosed", new { id = info.Id });
            if (_inlineColorFlyout != flyout) return;
            _inlineColorFlyout = null; _inlineColorContext = null;
        };
        flyout.ShowAt(EditorHost, new FlyoutShowOptions { Position = new Point(info.X, info.Y), ShowMode = info.Auto ? FlyoutShowMode.Transient : FlyoutShowMode.Standard });
    }

    private void RefreshFormattingToolbar()
    {
        RefreshFormattingBackgrounds();
        EditorFormattingToolbar.PrimaryCommands.Clear();
        EditorFormattingCard.Visibility = _settings.EditorShowFormattingToolbar && _settings.EditorToolbarCommands.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        foreach (var id in _settings.EditorToolbarCommands)
        {
            var button = FormattingButton(id, command =>
            {
                if (!InEditorView || _editorLoadingSession is not null || _editorReadingVersion is not null) return;
                EditorHost.FocusEditor();
                _ipcRouter.SendNotification("editor.toolbarCommand", new { command });
            });
            if (button is null) continue;
            button.IsCompact = true; button.LabelPosition = CommandBarLabelPosition.Default;
            button.AllowFocusOnInteraction = false;
            button.Width = 44;
            // 使用官方 Compact 模板高度，不强行压缩按钮的内容与悬停背景。
            if (button.Icon is FontIcon icon) icon.FontSize = 16;
            ToolTipService.SetToolTip(button, button.Label);
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, button.Label);
            EditorFormattingToolbar.PrimaryCommands.Add(button);
        }
    }
}
