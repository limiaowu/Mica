using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Mica.Controls;

// 保留官方按钮、默认键、焦点和主题；在首次测量前约束操作区，不在 Opened 后改布局。
internal sealed class CompactContentDialog : ContentDialog
{
    public CompactContentDialog() => DefaultStyleKey = typeof(ContentDialog);

    protected override void OnApplyTemplate()
    {
        base.OnApplyTemplate();
        if (GetTemplateChild("CommandSpace") is Grid actions)
            actions.HorizontalAlignment = HorizontalAlignment.Right;
    }
}
