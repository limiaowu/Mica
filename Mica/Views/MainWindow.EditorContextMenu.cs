using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Mica.IPC.Handlers;
using Mica.Services;
using Windows.Foundation;

namespace Mica;

// 编辑器菜单共用原生外壳。图标组只在 Secondary 中占一项，不参与 Primary 的翻转。
public sealed partial class MainWindow
{
    private CommandBarFlyout? _editorContextFlyout;
    private int? _detailsMenuContext;
    private bool _detailsMenuOpen;
    private int _automaticTextContext;

    private static CommandBarFlyout CreateEditorContextMenu() => new()
    {
        AlwaysExpanded = true,
        ShouldConstrainToRootBounds = false,
        Placement = FlyoutPlacementMode.BottomEdgeAlignedLeft,
    };

    private void ShowEditorContextMenu(CommandBarFlyout flyout, double x, double y, bool automatic = false)
    {
        CloseAutomaticFormatting();
        _inlineColorFlyout?.Hide();
        _editorContextFlyout?.Hide();
        if (_detailsMenuContext is int detailsId)
        {
            // 图标组之后、段落菜单之前，放置最高频的折叠操作。
            var insertion = flyout.SecondaryCommands.Count > 1 && flyout.SecondaryCommands[0] is AppBarElementContainer ? 2 : 0;
            flyout.SecondaryCommands.Insert(insertion, EditorAction(_detailsMenuOpen ? "收起折叠块" : "展开折叠块", _detailsMenuOpen ? "\uE70E" : "\uE70D", () => {
                flyout.Hide();
                _ipcRouter.SendNotification("editor.contextCommand", new { id = detailsId, command = "toggleEnclosingDetails" });
            }));
        }
        if (automatic)
        {
            // 复用 CommandBarFlyout 的原生命令栏，包含同一溢出样式、悬浮子菜单和键盘逻辑。
            // 不关联 owning Flyout：微软控件只在 Standard owning Flyout 中主动取焦点。
            var bar = new CommandBarFlyoutCommandBar
            {
                IsSticky = true, IsDynamicOverflowEnabled = false,
                OverflowButtonVisibility = CommandBarOverflowButtonVisibility.Collapsed,
                AllowFocusOnInteraction = false,
            };
            while (flyout.SecondaryCommands.Count > 0)
            {
                var command = flyout.SecondaryCommands[0];
                flyout.SecondaryCommands.RemoveAt(0);
                bar.SecondaryCommands.Add(command);
            }
            var buttons = bar.SecondaryCommands.OfType<AppBarButton>()
                .Concat(bar.SecondaryCommands.OfType<AppBarElementContainer>()
                    .SelectMany(group => (group.Content as Grid)?.Children.OfType<AppBarButton>() ?? []))
                .ToArray();
            foreach (var button in buttons)
            {
                button.AllowFocusOnInteraction = false;
                if (button.Flyout is null) button.Click += (_, _) => CloseAutomaticFormatting();
            }
            bar.Loaded += (_, _) => bar.IsOpen = true;
            ShowAutomaticFormatting(bar, _automaticTextContext, x, y, () =>
            {
                foreach (var button in buttons) button.Flyout?.Hide();
                bar.IsOpen = false;
                while (bar.SecondaryCommands.Count > 0) bar.SecondaryCommands.RemoveAt(0);
            });
            return;
        }
        _editorContextFlyout?.Hide();
        _editorContextFlyout = flyout;
        flyout.Closed += (_, _) => { if (_editorContextFlyout == flyout) _editorContextFlyout = null; };
        // 不读窗口/屏幕几何，不二次定位；原生 Popup 自己处理屏幕边界。
        flyout.ShowAt(EditorHost, new FlyoutShowOptions { Position = new Point(x, y), ShowMode = automatic ? FlyoutShowMode.Transient : FlyoutShowMode.Standard });
    }

    private void AddEditorIconGroup(CommandBarFlyout owner, params AppBarButton[] buttons)
    {
        var grid = new Grid { ColumnSpacing = 2, RowSpacing = 2 };
        var columns = Math.Min(_settings.EditorContextMenuColumns, Math.Max(1, buttons.Length));
        for (var column = 0; column < columns; column++) grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        for (var i = 0; i < buttons.Length; i++)
        {
            if (i % columns == 0) grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var button = buttons[i];
            var label = button.Label;
            button.Width = 46;
            button.Height = 38;
            button.IsCompact = true;
            button.LabelPosition = CommandBarLabelPosition.Collapsed;
            // 只覆盖图标格的官方模板资源：隐藏子菜单箭头及其占位，统一 Viewbox 尺寸和上下留白。
            // 保留 Flyout 关联，让原生控件继续管理子弹层的焦点、键盘和关闭行为。
            button.Resources["AppBarButtonHasFlyoutChevronVisibility"] = Visibility.Collapsed;
            button.Resources["AppBarButtonContentHeight"] = 16d;
            button.Resources["AppBarThemeMinHeight"] = 38d;
            button.Resources["AppBarThemeCompactHeight"] = 38d;
            button.Resources["AppBarButtonContentViewboxCollapsedMargin"] = new Thickness(0, 11, 0, 11);
            button.Resources["AppBarButtonContentViewboxCompactMargin"] = new Thickness(0, 11, 0, 11);
            if (button.Icon is FontIcon icon) icon.FontSize = 16;
            AutomationProperties.SetName(button, label);
            ToolTipService.SetToolTip(button, label);
            if (button.Flyout is null) button.Click += (_, _) => owner.Hide();
            Grid.SetRow(button, i / columns);
            Grid.SetColumn(button, i % columns);
            grid.Children.Add(button);
        }
        owner.SecondaryCommands.Add(new AppBarElementContainer { Content = grid, Padding = new Thickness(4, 3, 4, 3) });
        owner.SecondaryCommands.Add(new AppBarSeparator());
    }

    private AppBarButton EditorAction(string label, string glyph, Action run, bool enabled = true, bool active = false)
        => EditorAction(label, string.IsNullOrEmpty(glyph) ? null : AppIcon(glyph), run, enabled, active);

    private AppBarButton EditorAction(string label, IconElement? icon, Action run, bool enabled = true, bool active = false)
    {
        if (active && icon != null) icon.Foreground = ResBrush("AccentFillColorDefaultBrush");
        var button = new AppBarButton { Label = label, Icon = icon, IsEnabled = enabled };
        button.Click += (_, _) => run();
        return button;
    }

    // Geometry 也不能在不同 PathIcon 之间复用，否则第二次打开菜单可能抛 E_INVALIDARG。
    // 模板每次实例化整棵对象树，图标及其 Data 都有独立实例。
    private static PathIcon MenuIcon(string name) =>
        (PathIcon)((DataTemplate)Application.Current.Resources[$"EditorMenuIcon_{name}"]).LoadContent();

    private static IconElement? TableOpIcon(string op, IconElement? fallback = null) => op switch
    {
        "mergeCells" or "splitCell" or "addRowBefore" or "addRowAfter" or "addColBefore" or "addColAfter"
            or "moveRowUp" or "moveRowDown" or "moveColLeft" or "moveColRight"
            or "deleteRow" or "deleteCol" or "deleteTable"
            or "tablePosLeft" or "tablePosCenter" or "tablePosRight" or "tablePosFull" => MenuIcon(op),
        _ => fallback,
    };

    private AppBarButton EditorSubmenu(string label, Action<string> run, params (string label, string command)[] entries)
    {
        var menu = Unbounded(new MenuFlyout());
        foreach (var (text, command) in entries)
        {
            var item = new MenuFlyoutItem { Text = text, Icon = command.StartsWith("table.") ? TableOpIcon(command[6..]) : null };
            item.Click += (_, _) => { _editorContextFlyout?.Hide(); run(command); };
            menu.Items.Add(item);
        }
        return new AppBarButton { Label = label, Flyout = menu, Icon = label switch {
            "插入公式" => MenuIcon("insertFormula"), "插入标签" => MenuIcon("insertTag"),
            "样式模板" => MenuIcon("styleTemplate"), _ => null } };
    }

    private void AddClipboardFormatMenus(IList<ICommandBarElement> items, Action<string> run, bool hasSelection)
    {
        var copy = EditorSubmenu("复制为", run, ("Markdown", "copyMarkdown"), ("纯文本", "copyPlain"), ("HTML", "copyHtml"));
        copy.IsEnabled = hasSelection;
        items.Add(copy);
        items.Add(EditorSubmenu("粘贴为", run, ("Markdown", "pasteMarkdown"), ("纯文本", "pastePlain")));
    }

    private void ShowTextContextMenu(TextMenuHandler.TextMenuInfo info)
    {
        if (info.Kind == "dismissAutomaticUI") { CloseAutomaticFormatting(); return; }
        if (info.Kind == "dismissEditorUI") { CloseAutomaticFormatting(); _editorContextFlyout?.Hide(); _inlineColorFlyout?.Hide(); return; }
        if (info.Kind == "dismissPicker") { if (_automaticFormattingContext == info.Id) CloseAutomaticFormatting(); if (_inlineColorContext == info.Id) _inlineColorFlyout?.Hide(); return; }
        if (!InEditorView) return;
        if (info.Kind is "backgroundPicker" or "foregroundPicker" or "colorPicker") { ShowInlineColorPicker(info); return; }
        if (info.Kind == "detailsContext") { _detailsMenuContext = info.Active.Contains("details") ? info.Id : null; _detailsMenuOpen = info.Active.Contains("open"); return; }
        _automaticTextContext = info.Id;
        var flyout = CreateEditorContextMenu();
        flyout.Closed += (_, _) => _ipcRouter.SendNotification("editor.contextClosed", new { id = info.Id });
        void Run(string command)
        {
            CloseAutomaticFormatting();
            flyout.Hide();
            _ipcRouter.SendNotification("editor.contextCommand", new { id = info.Id, command });
        }
        AppBarButton Cmd(string label, string glyph, string command, bool enabled = true) =>
            EditorAction(label, glyph, () => Run(command), enabled, info.Active.Contains(command));
        var icons = new List<AppBarButton>();
        if (info.Kind is "text" or "source")
        {
            foreach (var command in _settings.EditorContextCommands)
            {
                if (info.InTable && command is "paragraph" or "blockquote" or "codeBlock" or "mathBlock" or "insertDetails" or "hr") continue;
                var button = FormattingButton(command, Run, () => InlineColorPalette(info.Id, () => { CloseAutomaticFormatting(); flyout.Hide(); }), info.HasSelection);
                if (button is null) continue;
                if (command == "undo") button.IsEnabled = info.CanUndo;
                if (command == "redo") button.IsEnabled = info.CanRedo;
                if (info.Active.Contains(command) && button.Icon is not null) button.Icon.Foreground = ResBrush("AccentFillColorDefaultBrush");
                icons.Add(button);
            }
        }
        else icons.AddRange(new[] {
            Cmd("剪切 · Ctrl+X", "\uE8C6", "cut", info.HasSelection),
            Cmd("复制 · Ctrl+C", "\uE8C8", "copy", info.HasSelection),
            Cmd("粘贴 · Ctrl+V", "\uE77F", "paste"), Cmd("全选 · Ctrl+A", "\uE8B3", "selectAll"),
        });
        if (icons.Count > 0) AddEditorIconGroup(flyout, icons.ToArray());
        var items = flyout.SecondaryCommands;
        if (info.ClipboardFormats)
            AddClipboardFormatMenus(items, Run, info.HasSelection);
        if (info.Kind is "text" or "source")
        {
            if (!info.InTable)
            {
                // 固定文字菜单独立于工具条聚合图标，保留完整段落、列表及插入入口。
                items.Add(EditorSubmenu("段落", Run, ("正文", "paragraph"), ("一级标题", "heading1"), ("二级标题", "heading2"),
                    ("三级标题", "heading3"), ("四级标题", "heading4"), ("五级标题", "heading5"), ("六级标题", "heading6"),
                    ("引用", "blockquote"), ("无序列表", "bulletList"), ("有序列表", "orderedList"), ("任务列表", "taskList")));
                items.Add(EditorSubmenu("插入", Run, ("表格", "table"), ("图片", "insertImage"), ("图册", "newGallery"),
                    ("代码块", "codeBlock"), ("公式块", "mathBlock"), ("折叠块", "insertDetails"), ("分割线", "hr")));
            }
        }
        if (info.Active.Contains("editing") && info.Kind == "math")
        {
            items.Add(Cmd("公式换行", "\uE751", "snippet.mathBreak"));
            items.Add(EditorSubmenu("插入公式", Run, ("分数", "snippet.fraction"), ("平方根", "snippet.root"),
                ("上下标", "snippet.scripts"), ("求和", "snippet.sum"), ("积分", "snippet.integral"),
                ("矩阵", "snippet.matrix"), ("分段函数", "snippet.cases"), ("多行对齐", "snippet.aligned")));
        }
        if (info.Active.Contains("editing") && info.Kind == "html")
        {
            items.Add(EditorSubmenu("插入标签", Run, ("段落", "snippet.htmlP"), ("换行", "snippet.htmlBr"),
                ("链接", "snippet.htmlA"), ("加粗", "snippet.htmlStrong"), ("高亮", "snippet.htmlMark"),
                ("无序列表", "snippet.htmlList"), ("分组容器", "snippet.htmlDiv")));
            items.Add(EditorSubmenu("样式模板", Run, ("文字颜色", "snippet.htmlColor"), ("圆角卡片", "snippet.htmlCard")));
        }
        if (info.Kind == "gallery")
        {
            items.Add(Cmd("从文件添加", "\uE8B7", "galleryAdd"));
            items.Add(Cmd("从剪贴板添加", "\uE77F", "galleryPaste"));
            items.Add(EditorAction("排为一行", MenuIcon("galleryRow"), () => Run("gallerySingleRow")));
            items.Add(Cmd("自动排列", "\uE8A9", "galleryAuto"));
            items.Add(Cmd("显示 / 隐藏图册边框", "\uE91B", "galleryFrame"));
            items.Add(EditorAction("清空图册", MenuIcon("galleryClear"), () => Run("galleryClear")));
        }
        if (!string.IsNullOrEmpty(info.BlockName))
        {

            if (info.Kind is "math" or "html")
                items.Add(info.Active.Contains("editing")
                    ? EditorAction("完成编辑", MenuIcon("finishEditing"), () => Run("editBlock"))
                    : Cmd("编辑源码", "\uE70F", "editBlock"));
            if (items.Count > 0 && items[items.Count - 1] is not AppBarSeparator)
                items.Add(new AppBarSeparator());
            items.Add(Cmd($"删除{info.BlockName}", "\uE74D", "deleteBlock"));
        }
        if (info.Kind == "blocks") items.Add(Cmd("删除选中内容", "\uE74D", "deleteSelection"));
        if (items.Count > 0 && items[items.Count - 1] is AppBarSeparator) items.RemoveAt(items.Count - 1);
        if (items.Count > 0) ShowEditorContextMenu(flyout, info.X, info.Y, info.Auto);
    }
}
