using System.ComponentModel;
using System.Numerics;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Mica.Models;
using Mica.Services;

namespace Mica.Controls;

public sealed partial class NotebookCard : UserControl
{
    // XAML 入口按对象接收数据，避免 XAML 类型生成器尝试 new 含 required 字段的 Notebook。
    public static readonly DependencyProperty NotebookProperty = DependencyProperty.Register(nameof(Notebook), typeof(object), typeof(NotebookCard),
        new PropertyMetadata(null, (sender, _) => ((NotebookCard)sender).Observe()));
    public object? Notebook { get => GetValue(NotebookProperty); set => SetValue(NotebookProperty, value); }
    private Notebook? _observed;
    private string? _imagePath;
    private bool _live;
    private uint _sourceWidth, _sourceHeight;
    private NotebookCoverCrop _crop = new();

    public NotebookCard()
    {
        InitializeComponent();
        // 封面和半透明信息栏共享同一外圆角，避免各层边界错开。
        var visual = ElementCompositionPreview.GetElementVisual(CardSurface);
        var geometry = visual.Compositor.CreateRoundedRectangleGeometry();
        geometry.Size = new Vector2(220, 220);
        geometry.CornerRadius = new Vector2(8, 8);
        visual.BorderMode = Microsoft.UI.Composition.CompositionBorderMode.Soft;
        visual.Clip = visual.Compositor.CreateGeometricClip(geometry);
        Loaded += (_, _) => Observe();
        Unloaded += (_, _) => { if (_observed is not null) _observed.PropertyChanged -= OnNotebookChanged; _observed = null; };
        SizeChanged += (_, _) => LayoutImage();
    }

    private void Observe()
    {
        if (_observed is not null) _observed.PropertyChanged -= OnNotebookChanged;
        _observed = IsLoaded ? Notebook as Notebook : null;
        if (_observed is not null) _observed.PropertyChanged += OnNotebookChanged;
        Refresh();
    }

    private void OnNotebookChanged(object? sender, PropertyChangedEventArgs e) => Refresh();

    private void Refresh()
    {
        var notebook = Notebook as Notebook;
        NameText.Text = string.IsNullOrWhiteSpace(notebook?.Name) ? "未命名笔记本" : notebook.Name;
        DescriptionText.Text = notebook?.ShortDescription ?? "暂无简介";
        CountText.Text = notebook?.CountText ?? "0 篇笔记";
        StatusIcons.Notebook = notebook;
        StateBadge.Visibility = notebook is not null && (notebook.IsStarred || notebook.IsCurrentWorkspace || notebook.PathAvailable == false)
            ? Visibility.Visible : Visibility.Collapsed;
        Initial.Text = notebook?.Initial ?? "?";
        ToolTipService.SetToolTip(this, notebook?.Path);
        if (!_live && _imagePath != notebook?.CoverImagePath)
        {
            _imagePath = notebook?.CoverImagePath;
            CoverImage.Source = notebook?.CoverImage;
        }
        Placeholder.Visibility = CoverImage.Source is null ? Visibility.Visible : Visibility.Collapsed;
        LayoutImage();
    }

    internal void PreviewCrop(ImageSource source, uint width, uint height, NotebookCoverCrop crop)
    {
        _live = true; _sourceWidth = width; _sourceHeight = height; _crop = crop;
        CoverImage.Source = source;
        Placeholder.Visibility = Visibility.Collapsed;
        LayoutImage();
    }

    private void LayoutImage()
    {
        if (CoverCanvas is null) return;
        // 预览连同字体、留白一起等比放大，截断位置与主页实际卡片保持一致。
        var width = CardSurface.Width;
        var height = CardSurface.Height;
        CoverCanvas.Clip = new RectangleGeometry { Rect = new Windows.Foundation.Rect(0, 0, width, height) };
        if (_live)
        {
            var bounds = NotebookCoverService.Bounds(_sourceWidth, _sourceHeight, _crop);
            var scale = width / bounds.Width;
            CoverImage.Width = _sourceWidth * scale; CoverImage.Height = _sourceHeight * scale;
            Canvas.SetLeft(CoverImage, -bounds.X * scale); Canvas.SetTop(CoverImage, -bounds.Y * scale);
        }
        else
        {
            CoverImage.Width = width; CoverImage.Height = height;
            Canvas.SetLeft(CoverImage, 0); Canvas.SetTop(CoverImage, 0);
        }
    }
}
