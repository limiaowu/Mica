using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Imaging;
using Mica.Models;
using Mica.Services;

namespace Mica.Controls;

// 复用正文图片裁剪的选框/把手/遮罩交互，封面始终锁定正方形。
internal sealed class NotebookCoverEditor : StackPanel
{
    private readonly CropSelector _selector;
    private readonly NotebookCoverService.WorkingImage _source;
    internal NotebookCoverCrop Crop
    {
        get
        {
            var (left, top, width, height) = _selector.GetCrop();
            var edge = Math.Max(1, Math.Min(width * _source.Width, height * _source.Height));
            return new(left + width / 2, top + height / 2, Math.Min(_source.Width, _source.Height) / edge);
        }
    }

    internal NotebookCoverEditor(NotebookCoverService.WorkingImage source, NotebookCoverCrop crop, Notebook preview, double availableWidth, double availableHeight)
    {
        _source = source;
        Spacing = 12;
        Width = Math.Min(1000, Math.Max(280, availableWidth - 112));
        var wide = Width >= 800;
        Children.Add(new TextBlock { Text = "拖动选框移动取景，拖动边角调整范围。预览与实际卡片一致。", TextWrapping = TextWrapping.Wrap });
        var layout = new Grid { ColumnSpacing = 24, RowSpacing = 16 };
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = wide ? GridLength.Auto : new GridLength(0) });
        layout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        layout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var bitmap = new BitmapImage(new Uri(source.Path));
        var maxWidth = wide ? Width - 336 : Width - 32;
        _selector = new CropSelector(bitmap, source.Width, source.Height, maxWidth, Math.Clamp(availableHeight - 340, 200, 460));
        _selector.SetAspectRatio(1);
        var bounds = NotebookCoverService.Bounds(source.Width, source.Height, crop);
        _selector.SetCrop((double)bounds.X / source.Width, (double)bounds.Y / source.Height,
            (double)bounds.Width / source.Width, (double)bounds.Height / source.Height);
        _selector.SetAspectRatio(1);
        var card = new NotebookCard { Notebook = preview, Width = 280, Height = 280 };
        var result = new StackPanel { Spacing = 10, HorizontalAlignment = HorizontalAlignment.Center };
        result.Children.Add(new TextBlock { Text = "卡片预览", FontWeight = Microsoft.UI.Text.FontWeights.SemiBold });
        result.Children.Add(card);
        var dimensions = new TextBlock { FontSize = 12 };
        result.Children.Add(dimensions);
        void UpdatePreview()
        {
            card.PreviewCrop(bitmap, source.Width, source.Height, Crop);
            if (!_selector.IsDragging)
            {
                var rectangle = NotebookCoverService.Bounds(source.Width, source.Height, Crop);
                dimensions.Text = $"取景 {rectangle.Width} × {rectangle.Height} 像素";
            }
        }
        _selector.CropChanged += UpdatePreview;
        layout.Children.Add(_selector);
        Grid.SetColumn(result, wide ? 1 : 0); Grid.SetRow(result, wide ? 0 : 1);
        layout.Children.Add(result);
        Children.Add(layout);
        var reset = new Button { Content = "恢复默认构图", HorizontalAlignment = HorizontalAlignment.Left };
        reset.Click += (_, _) =>
        {
            var edge = Math.Min(source.Width, source.Height);
            _selector.SetCrop((source.Width - edge) / (2d * source.Width), (source.Height - edge) / (2d * source.Height),
                (double)edge / source.Width, (double)edge / source.Height);
        };
        Children.Add(reset);
        UpdatePreview();
    }
}
