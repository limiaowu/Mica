using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Mica.Views;

// 统计与问题分开呈现；不展示临时目录，也不将浏览器错误原文作为用户说明。
public sealed class ExportReportView : StackPanel
{
    public ExportReportView() { Spacing = 8; ShowMessage("尚未统计", "点击统计详情，查看本次导出的数量和需要留意的问题。"); }
    private static TextBlock Label(string text, double size = 13) => new() { Text = text, FontSize = size, TextWrapping = TextWrapping.Wrap };
    private static Border Card(UIElement child) => new() { Child = child, Padding = new Thickness(8), CornerRadius = new CornerRadius(8),
        Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
        BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"], BorderThickness = new Thickness(1) };
    public void ShowMessage(string title, string message)
    {
        Children.Clear(); Children.Add(Label(title, 15)); Children.Add(Card(Label(message)));
    }
    public void ShowSummary(int notes, int changed, int references, int images, IEnumerable<string> warnings)
    {
        Children.Clear(); Children.Add(Label("导出详情", 15));
        var grid = new Grid { ColumnSpacing = 8, RowSpacing = 8 };
        grid.ColumnDefinitions.Add(new()); grid.ColumnDefinitions.Add(new());
        grid.RowDefinitions.Add(new()); grid.RowDefinitions.Add(new());
        var values = new[] { (notes, "篇笔记"), (changed, "篇副本调整引用"), (references, "处图片引用"), (images, "个图片文件") };
        for (var i = 0; i < values.Length; i++) {
            var content = new StackPanel { Spacing = 2 }; content.Children.Add(Label(values[i].Item1.ToString(), 18)); content.Children.Add(Label(values[i].Item2));
            var card = Card(content); Grid.SetRow(card, i / 2); Grid.SetColumn(card, i % 2); grid.Children.Add(card);
        }
        Children.Add(grid);
        var issues = warnings.Distinct().ToList();
        Children.Add(Label(issues.Count == 0 ? "✓ 未发现需要处理的问题" : $"⚠ 需要留意 · {issues.Count} 项", 13));
        foreach (var raw in issues) {
            var split = raw.IndexOf('：');
            var source = split >= 0 ? raw[..split] : "导出提示";
            var message = split >= 0 ? raw[(split + 1)..] : raw;
            try { message = Uri.UnescapeDataString(message); } catch (UriFormatException) { }
            message = message.Replace("链接目标未包含在导出中：", "链接指向未选中的笔记，导出后可能无法打开。目标：")
                .Replace("保留网络图片：", "此图片仍需联网才能显示：");
            if (message.StartsWith("图片未打包：")) {
                var end = message.IndexOf('（'); if (end >= 0) message = message[..end];
                message += "。请检查图片是否存在、网络是否可用。";
            }
            var content = new StackPanel { Spacing = 6 };
            content.Children.Add(Label(source)); content.Children.Add(Label(message)); Children.Add(Card(content));
        }
    }
}
