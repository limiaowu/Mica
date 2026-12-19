using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Mica.Services;

// 设置、右键菜单和顶部工具条共用命令身份；布局偏好不影响快捷键或文档内容。
public static class EditorCommandCatalog
{
    public sealed record Entry(string Id, string Label, string Glyph)
    {
        // 每个容器获得自己的原生图标，不经 IconSourceElement 的空值切换/几何转移路径。
        public IconElement Icon => CreateIcon(Id);
    }

    private static string? CustomIcon(string id) => id switch
    {
        "colors" => "textColor",
        "inlineCode" or "mathInline" or "htmlSup" or "htmlSub" or "link" or "paragraph"
            or "heading1" or "heading2" or "heading3" or "heading4" or "heading5" or "heading6"
            or "orderedList" or "codeBlock" or "mathBlock" or "insertDetails" or "hr" or "newGallery" => "format_" + id,
        _ => null,
    };

    public static IconElement CreateIcon(string id)
    {
        var entry = Find(id) ?? throw new ArgumentException("Unknown editor command", nameof(id));
        return CustomIcon(id) is string name
            ? (PathIcon)((DataTemplate)Application.Current.Resources[$"EditorMenuIcon_{name}"]).LoadContent()
            : new FontIcon { Glyph = entry.Glyph, FontSize = 16 };
    }

    public static readonly Entry[] Entries =
    [
        new("cut", "剪切", "\uE8C6"), new("copy", "复制", "\uE8C8"), new("paste", "粘贴", "\uE77F"), new("selectAll", "全选", "\uE8B3"),
        new("colors", "文字颜色与高亮", "\uE8D2"),
        new("bold", "加粗", "\uE8DD"), new("italic", "斜体", "\uE8DB"), new("strikethrough", "删除线", "\uEDE0"),
        new("inlineCode", "行内代码", "\uE943"), new("mathInline", "行内公式", "\uE8EF"),
        new("htmlUnderline", "下划线", "\uE8DC"), new("htmlSub", "下标", "\uEDDF"), new("htmlSup", "上标", "\uEDDE"), new("link", "超链接", "\uE71B"),
        new("paragraph", "正文", "\uE8A5"), new("heading1", "一级标题", "\uE8D2"), new("heading2", "二级标题", "\uE8D2"),
        new("heading3", "三级标题", "\uE8D2"), new("heading4", "四级标题", "\uE8D2"), new("heading5", "五级标题", "\uE8D2"), new("heading6", "六级标题", "\uE8D2"),
        new("blockquote", "引用", "\uE90A"), new("bulletList", "无序列表", "\uE8FD"), new("orderedList", "有序列表", "\uE8FD"), new("taskList", "任务列表", "\uE73A"),
        new("codeBlock", "代码块", "\uE943"), new("mathBlock", "公式块", "\uE8EF"), new("insertDetails", "折叠块", "\uE70D"), new("hr", "分割线", "\uE738"),
        new("table", "插入表格", "\uE80A"), new("insertImage", "插入图片", "\uE91B"), new("newGallery", "新建图册", "\uE8B9"),
        new("undo", "撤销", "\uE7A7"), new("redo", "重做", "\uE7A6"),
    ];
    public static readonly string[] DefaultContext = ["cut", "copy", "paste", "colors", "bold", "italic", "inlineCode", "mathInline"];
    public static readonly string[] DefaultToolbar = ["undo", "redo", "bold", "italic", "colors", "bulletList", "orderedList", "link"];
    public static Entry? Find(string id) => Entries.FirstOrDefault(entry => entry.Id == id);
    // 保留旧布局中第一个颜色入口的位置；明确隐藏全部颜色入口的用户不会被强行添加。
    public static string[] Normalize(IEnumerable<string>? commands, string[] fallback) => (commands ?? fallback)
        .Select(id => id is "foreground" or "background" or "htmlMark" ? "colors" : id)
        .Where(id => Find(id) is not null).Distinct().ToArray();
}
