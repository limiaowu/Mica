using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Windows.Foundation;

namespace Mica;

public sealed partial class MainWindow
{
    private Popup? _automaticFormattingPopup;
    private Action? _automaticFormattingClosed;
    private int? _automaticFormattingContext;
    private bool _automaticFormattingHooked;

    private void CloseAutomaticFormatting()
    {
        var popup = _automaticFormattingPopup;
        if (popup is null) return;
        _automaticFormattingPopup = null;
        _automaticFormattingContext = null;
        popup.IsOpen = false;
        popup.Child = null;
        var closed = _automaticFormattingClosed;
        _automaticFormattingClosed = null;
        closed?.Invoke();
    }

    // 自动出现的浮层不是模态菜单：不轻消除、不主动 Focus，编辑器继续接收原始按键。
    // 手动右键仍使用 CommandBarFlyout；自动菜单直接显示相同文字子菜单。
    private void ShowAutomaticFormatting(FrameworkElement content, int id, double x, double y, Action? restore = null)
    {
        CloseAutomaticFormatting();
        if (!_automaticFormattingHooked)
        {
            _automaticFormattingHooked = true;
            ((UIElement)EditorHost.XamlRoot.Content).AddHandler(UIElement.PointerPressedEvent,
                new Microsoft.UI.Xaml.Input.PointerEventHandler((_, _) => CloseAutomaticFormatting()), true);
            EditorHost.SizeChanged += (_, _) => CloseAutomaticFormatting();
            Activated += (_, args) => { if (args.WindowActivationState == WindowActivationState.Deactivated) CloseAutomaticFormatting(); };
            Closed += (_, _) => CloseAutomaticFormatting();
        }
        // 原生命令栏自行绘制完整菜单及阴影，外层仅提供无焦点锚点，避免叠两层边框。
        var nativeMenu = content is CommandBarFlyoutCommandBar;
        FrameworkElement card;
        if (nativeMenu) card = content;
        else
        {
            var border = (Border)((DataTemplate)Application.Current.Resources["EditorAutomaticFormattingCard"]).LoadContent();
            border.Child = content;
            card = border;
        }
        card.RequestedTheme = EditorHost.ActualTheme;
        Windows.Foundation.TypedEventHandler<FrameworkElement, object> syncTheme = (_, _) => card.RequestedTheme = EditorHost.ActualTheme;
        EditorHost.ActualThemeChanged += syncTheme;
        card.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
        var point = EditorHost.TransformToVisual((UIElement)EditorHost.XamlRoot.Content).TransformPoint(new Point(x, y));
        var size = EditorHost.XamlRoot.Size;
        // 非模态 Popup 没有 Flyout 的自动避让；仅自动浮层在根坐标中限制边界。
        var popup = new Popup
        {
            XamlRoot = EditorHost.XamlRoot, Child = card, IsLightDismissEnabled = false,
            HorizontalOffset = Math.Clamp(point.X, 8, Math.Max(8, size.Width - card.DesiredSize.Width - 8)),
            VerticalOffset = point.Y + card.DesiredSize.Height + 8 <= size.Height
                ? point.Y + 8 : Math.Max(8, point.Y - card.DesiredSize.Height - 24),
        };
        _automaticFormattingPopup = popup;
        _automaticFormattingContext = id;
        _automaticFormattingClosed = () =>
        {
            EditorHost.ActualThemeChanged -= syncTheme;
            if (card is Border border) border.Child = null;
            restore?.Invoke();
            _ipcRouter.SendNotification("editor.contextClosed", new { id });
        };
        popup.IsOpen = true;
    }
}
