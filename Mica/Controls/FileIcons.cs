using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Mica.Controls;

// 每次实例化模板，图标及几何均独立。WinUI 不能像 WPF 那样直接复用这些几何资源。
public static class FileIcons
{
    // 首次使用工厂时判断一次。Win11 原生字形与 Win10 矢量回退共用语义名称。
    private static readonly bool UseFluentGlyphs = OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000);
    private static string? NativeGlyph(string name) => name switch
    {
        "openFolder" => "\uE838",
        "star" => "\uE734",
        "starFilled" => "\uE735",
        "info" => "\uE946",
        "edit" => "\uE70F",
        "rename" => "\uE8AC",
        _ => UseFluentGlyphs ? name switch
        {
            "fileList" => "\uE8A4",
            "outline" => "\uE9A4",
            "folder" => "\uE8B7",
            "newFolder" => "\uE8F4",
            _ => null,
        } : null,
    };

    // 顶部切换图标沿用原生 20 字号；字体留白使其可见轮廓小于字号。
    // 普通菜单仍为 16 字号，Win10 自绘轮廓始终为 16 DIP。
    private static double NativeFontSize(string name) => name is "fileList" or "outline" ? 20 : 16;

    // 绑定只传名称。x:Bind 会合并相同表达式，不能让 Geometry 作为多个图标的绑定结果。
    public static readonly DependencyProperty NameProperty = DependencyProperty.RegisterAttached(
        "Name", typeof(string), typeof(FileIcons), new PropertyMetadata(null, OnNameChanged));
    public static string GetName(DependencyObject target) => (string)target.GetValue(NameProperty);
    public static void SetName(DependencyObject target, string value) => target.SetValue(NameProperty, value);
    private static void OnNameChanged(DependencyObject target, DependencyPropertyChangedEventArgs args)
    {
        if (target is IconSourceElement element)
        {
            element.IconSource = args.NewValue is string sourceName ? CreateSource(sourceName) : null;
            if (args.NewValue is string name && name is "fileList" or "outline")
            {
                // 给原生字形留足布局空间，不将 20 字号再次压进 16 DIP 容器。
                element.Width = element.Height = NativeGlyph(name) is not null ? NativeFontSize(name) : 16;
            }
        }
        else if (target is PathIcon icon)
            icon.Data = args.NewValue is string pathName ? Data(pathName) : null;
    }

    // 控件、IconSource、Geometry 均独立创建，不缓存可视对象。
    public static IconElement Create(string name) => NativeGlyph(name) is string glyph
        ? new FontIcon { Glyph = glyph, FontFamily = new FontFamily(UseFluentGlyphs ? "Segoe Fluent Icons" : "Segoe MDL2 Assets"), FontSize = NativeFontSize(name) }
        : CreatePath(name);

    public static IconSource CreateSource(string name) => NativeGlyph(name) is string glyph
        ? new FontIconSource { Glyph = glyph, FontFamily = new FontFamily(UseFluentGlyphs ? "Segoe Fluent Icons" : "Segoe MDL2 Assets"), FontSize = NativeFontSize(name) }
        : new PathIconSource { Data = Data(name) };

    // 显式 PathIcon 调用保持矢量语义；系统可变图标在 XAML 中使用 IconSourceElement。
    private static PathIcon CreatePath(string name) =>
        (PathIcon)((DataTemplate)Application.Current.Resources[$"FileIcon_{name}"]).LoadContent();

    public static Geometry Data(string name)
    {
        var icon = CreatePath(name);
        var geometry = icon.Data;
        icon.Data = null; // 先脱离临时图标，再交给目标 PathIcon / PathIconSource。
        return geometry;
    }
}
