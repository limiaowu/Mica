using Microsoft.UI.Xaml.Controls;

namespace Mica.Controls;

// 两处缩放入口共用菜单单选项，使用原生圆点标记。
public sealed class ZoomPresetPicker : MenuFlyout
{
    private readonly List<RadioMenuFlyoutItem> _choices = [];
    public event EventHandler<double>? ZoomSelected;

    public ZoomPresetPicker()
    {
        var group = Guid.NewGuid().ToString();
        foreach (var percent in new[] { 50, 75, 100, 125, 150, 175, 200, 250, 300 })
        {
            var item = new RadioMenuFlyoutItem { Text = $"{percent}%", Tag = percent / 100.0, GroupName = group };
            item.Click += (_, _) => ZoomSelected?.Invoke(this, (double)item.Tag);
            _choices.Add(item); Items.Add(item);
        }
        SetFactor(1);
    }

    public void SetFactor(double factor)
    {
        foreach (var item in _choices) item.IsChecked = Math.Abs((double)item.Tag - factor) < 0.00001;
    }
}
