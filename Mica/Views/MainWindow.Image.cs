using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Mica.IPC.Handlers;
using Serilog;
using Windows.ApplicationModel.DataTransfer;
using Windows.Foundation;
using Windows.Storage.Streams;

namespace Mica;

// MainWindow partial：图片右键菜单（WinUI 原生 CommandBarFlyout）。
// 由 web 端经 host.imageMenu 转发触发（右键点在图片上时 web 先选中该图，再把坐标+属性发来）。
// 复制图片/复制路径/在资源管理器显示 = 宿主侧直接做（已有绝对路径）；大小/圆角/边框/翻转/对齐/裁剪/删除 = 经
// editor.imageOp 回传 web 在选中图上执行。大小/圆角/边框做成子 Flyout 内嵌滑块（拖动预览、停手提交），
// 取代原图片浮动条（浮条已下线）。
public sealed partial class MainWindow
{
    // 图片菜单与文本/表格共用紧凑图标组，参数仍使用原生子 Flyout 的 preview/commit。
    // 组内图的大小由图册布局决定，因此不显示单图“大小 / 对齐”。
    private void ShowImageContextMenu(ImageMenuHandler.ImageMenuInfo info)
    {
        if (!InEditorView) return;
        // web 传来的绝对路径可能是「正斜杠 + 未解析的 ..」（如 F:/test/日记/../.mica/x.png）——explorer /select 与部分
        // 文件 API 不认这种形式（用户反馈 5「只打开桌面」、反馈 4「复制不到」）。先 GetFullPath 规范成标准 Windows 路径。
        string abs = "";
        if (!string.IsNullOrEmpty(info.Abs))
        {
            try { abs = Path.GetFullPath(info.Abs); } catch { abs = info.Abs; }
        }
        bool multiple = info.Count > 1;
        bool hasFile = !multiple && !string.IsNullOrEmpty(abs); // 多选不伪装成锚点那一张图的文件操作。
        bool grouped = info.Grouped;

        var flyout = CreateEditorContextMenu();

        // ---- 顶部图标条 ----
        var pc = new List<AppBarButton>();
        if (!grouped) // 大小：组内图大小由 flex 决定，不出
            pc.Add(new AppBarButton { Label = "大小", Icon = AppIcon(""), Flyout = BuildImageWidthFlyout(info.Width) });
        pc.Add(new AppBarButton { Label = "圆角", Icon = MenuIcon("radius"), Flyout = BuildImageSliderFlyout("radius", 0, 48, info.Radius ?? 0, "圆角 (px)", info.Mixed.Contains("radius")) });
        pc.Add(new AppBarButton { Label = "边框", Icon = MenuIcon("border"), Flyout = BuildImageSliderFlyout("border", 0, 6, info.Border ?? 0, "边框宽度 (px)", info.Mixed.Contains("border")) });
        var cropBtn = new AppBarButton { Label = "裁剪", Icon = AppIcon(""), IsEnabled = hasFile };
        bool cropRequested = false;
        cropBtn.Click += (_, _) =>
        {
            // ContentDialog 与 CommandBarFlyout 都在宿主 Popup 层。必须等右键菜单完成关闭后再打开裁剪，
            // 否则菜单会继续浮在模态遮罩和裁剪窗口上方。
            cropRequested = true;
            flyout.Hide();
        };
        flyout.Closed += (_, _) =>
        {
            if (cropRequested)
                _ = ShowImageCropDialogAsync(abs, string.IsNullOrEmpty(info.Crop) ? null : info.Crop, info.ContextId);
        };
        pc.Add(cropBtn);
        AddEditorIconGroup(flyout, pc.ToArray());

        // ---- 下方列表 ----
        var sc = flyout.SecondaryCommands;
        void SecSep() => sc.Add(new AppBarSeparator());

        // 对齐（组内图无意义 → 不出）：子菜单 左/中/右。
        if (!grouped)
        {
            var alignMenu = Unbounded(new MenuFlyout());
            foreach (var (text, value, op) in new[] { ("左对齐", "left", "alignLeft"), ("居中", "center", "alignCenter"), ("右对齐", "right", "alignRight") })
            {
                var item = new RadioMenuFlyoutItem { Text = text, Icon = MenuIcon(op + "Image"), GroupName = "micaImageAlign", IsChecked = info.Align == value };
                item.Click += (_, _) => _ipcRouter.SendNotification("editor.imageOp", new { op });
                alignMenu.Items.Add(item);
            }
            sc.Add(new AppBarButton { Label = "对齐", Icon = AppIcon(""), Flyout = alignMenu });
        }

        // 翻转：水平/垂直镜像（ToggleMenuFlyoutItem 显示当前状态，点击 toggle）。
        var flipSub = new AppBarButton { Label = "翻转", Icon = AppIcon("") };
        var flipMf = Unbounded(new MenuFlyout());
        var flipHItem = new ToggleMenuFlyoutItem { Icon = MenuIcon("flipHImage"), Text = info.Mixed.Contains("flipH") ? "水平翻转  —" : "水平翻转", IsChecked = !info.Mixed.Contains("flipH") && info.FlipH };
        flipHItem.Click += (_, _) => _ipcRouter.SendNotification("editor.imageOp", new { op = "flipH" });
        var flipVItem = new ToggleMenuFlyoutItem { Icon = MenuIcon("flipVImage"), Text = info.Mixed.Contains("flipV") ? "垂直翻转  —" : "垂直翻转", IsChecked = !info.Mixed.Contains("flipV") && info.FlipV };
        flipVItem.Click += (_, _) => _ipcRouter.SendNotification("editor.imageOp", new { op = "flipV" });
        flipMf.Items.Add(flipHItem);
        flipMf.Items.Add(flipVItem);
        flipSub.Flyout = flipMf;
        sc.Add(flipSub);
        SecSep();

        // 宿主侧直接做的项（已有绝对路径）：复制图片 / 复制路径 / 在资源管理器中显示。
        sc.Add(ImageHostBtn(multiple ? "复制选中图片" : "复制图片", "",
            () => _ipcRouter.SendNotification("editor.imageOp", new { op = "copy", contextId = info.ContextId })));
        var copyPaths = ImageHostBtn("复制图片路径", "", () => CopyTextToClipboard(string.Join(Environment.NewLine, info.Paths)), info.Paths.Length > 0);
        copyPaths.Icon = Mica.Controls.FileIcons.Create("copyPath");
        sc.Add(copyPaths);
        sc.Add(ImageHostBtn("在资源管理器中显示", "", () => RevealImagesInExplorer(info.Paths), info.Paths.Any(File.Exists)));

        // 替换：二级菜单「从文件 / 从剪贴板」（对标 Word）。网络/base64 图也可替换（落成本地图）。
        var replaceSub = new AppBarButton { Label = "替换图片", Icon = MenuIcon("imageReplace") };
        var replaceMf = Unbounded(new MenuFlyout());
        var fromFile = new MenuFlyoutItem { Text = "从文件", Icon = AppIcon("\uE8B7") };
        fromFile.Click += (_, _) => _ = grouped ? ReplaceGalleryImagesAsync(info.ContextId) : ReplaceImageFromFileAsync(info.ContextId);
        replaceMf.Items.Add(fromFile);
        var fromClip = new MenuFlyoutItem { Text = "从剪贴板", Icon = AppIcon("\uE77F") };
        fromClip.Click += (_, _) => _ipcRouter.SendNotification("editor.imageOp", new { op = "pasteImages", contextId = info.ContextId });
        replaceMf.Items.Add(fromClip);
        replaceSub.Flyout = replaceMf;
        sc.Add(replaceSub);
        SecSep();

        sc.Add(ImageHostBtn(grouped ? "从图册移除" : "删除图片", "", () => _ipcRouter.SendNotification("editor.imageOp", new { op = "delete" })));

        ShowEditorContextMenu(flyout, info.X, info.Y);
    }

    // ===== 图片菜单项工厂 =====

    // 下方列表里宿主直接执行的项（带图标、可禁用）。
    private AppBarButton ImageHostBtn(string label, string glyph, Action onClick, bool enabled = true)
    {
        var b = new AppBarButton { Label = label, Icon = AppIcon(glyph), IsEnabled = enabled };
        b.Click += (_, _) => onClick();
        return b;
    }

    // 下方列表里的子菜单项（AppBarButton.Flyout = MenuFlyout），各子项点击发 editor.imageOp{op}。
    private AppBarButton ImageSubBtn(string label, IconElement? icon, params (string text, string op)[] items)
    {
        var b = new AppBarButton { Label = label, Icon = icon };
        var mf = Unbounded(new MenuFlyout());
        foreach (var (text, op) in items)
        {
            var it = new MenuFlyoutItem { Text = text };
            it.Click += (_, _) => _ipcRouter.SendNotification("editor.imageOp", new { op });
            mf.Items.Add(it);
        }
        b.Flyout = mf;
        return b;
    }

    // 「大小」子 Flyout：宽度模式选择 + 宽度百分比滑块。拖动只预览（改实时 DOM、不提交）、停手/关闭才提交，防卡顿
    // （沿用原浮条 input 预览 / change 提交套路，见 imageSetup.runImageOp 的 'preview' 分支）。
    private Flyout BuildImageWidthFlyout(string currentWidth)
    {
        var flyout = Unbounded(new Flyout());
        var panel = new StackPanel { Spacing = 8, Padding = new Thickness(8), Width = 220 };

        // 解析当前宽度：百分比 → 指定百分比；空/非% → 自适应，滑块默认 60。
        int pct = 60; bool auto = true;
        if (!string.IsNullOrEmpty(currentWidth) && currentWidth.EndsWith("%")
            && int.TryParse(currentWidth.TrimEnd('%'), out var p))
        { pct = Math.Clamp(p, 10, 100); auto = false; }

        // 两种宽度模式是互斥选项，不用开关表达。
        // 同行展示互斥模式，与下面的数值调节留出层次。
        var mode = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 16, Margin = new Thickness(0, 0, 0, 8) };
        var automatic = new RadioButton { Content = "自适应", MinWidth = 0, IsChecked = auto };
        var percentage = new RadioButton { Content = "指定百分比", MinWidth = 0, IsChecked = !auto };
        mode.Children.Add(automatic);
        mode.Children.Add(percentage);
        var slider = new Slider { Minimum = 10, Maximum = 100, StepFrequency = 5, Value = pct, IsEnabled = !auto, Header = "显示宽度（占行宽 %）" };

        // 滑块拖动：实时预览 + 防抖提交（见 WireLiveSlider）。模式选择单独提交。
        WireLiveSlider(slider, flyout,
            v => _ipcRouter.SendNotification("editor.imageOp", new { op = "preview", key = "width", value = $"{v}%" }),
            v => _ipcRouter.SendNotification("editor.imageOp", new { op = "width", value = $"{v}%" }),
            () => percentage.IsChecked == true); // 自适应时滑块禁用、不提交宽度
        automatic.Checked += (_, _) =>
        {
            slider.IsEnabled = false;
            _ipcRouter.SendNotification("editor.imageOp", new { op = "width", value = "" });
        };
        percentage.Checked += (_, _) =>
        {
            slider.IsEnabled = true;
            _ipcRouter.SendNotification("editor.imageOp", new { op = "width", value = $"{(int)Math.Round(slider.Value)}%" });
        };

        panel.Children.Add(mode);
        panel.Children.Add(slider);
        flyout.Content = panel;
        return flyout;
    }

    // 「圆角 / 边框」子 Flyout：单滑块（0..max）。拖动实时预览、停手/关闭提交。op = radius / border（既是提交 op、也是预览 key）。
    private Flyout BuildImageSliderFlyout(string op, int min, int max, int current, string header, bool mixed = false)
    {
        var flyout = Unbounded(new Flyout());
        var panel = new StackPanel { Spacing = 6, Padding = new Thickness(8), Width = 200 };
        var slider = new Slider { Minimum = min, Maximum = max, StepFrequency = 1, Value = Math.Clamp(current, min, max), Header = header };
        WireLiveSlider(slider, flyout,
            v => _ipcRouter.SendNotification("editor.imageOp", new { op = "preview", key = op, value = v }),
            v => _ipcRouter.SendNotification("editor.imageOp", new { op, value = v }),
            null);
        panel.Children.Add(slider);
        flyout.Content = panel;
        return flyout;
    }

    // 给滑块挂「拖动实时预览 + 防抖提交」：ValueChanged 立刻 preview（改 DOM、不提交）并重置 260ms 防抖；
    // 停手 260ms 或子 Flyout 关闭时 commit（真正写回属性，触发一次事务）。canCommit 为可选门（自适应时挡掉宽度提交）。
    // 初值在调用前已设到 slider（此时还没挂 ValueChanged），故不会误触发首次提交。
    private void WireLiveSlider(Slider slider, Flyout flyout, Action<int> preview, Action<int> commit, Func<bool>? canCommit)
    {
        var timer = DispatcherQueue.CreateTimer();
        timer.Interval = TimeSpan.FromMilliseconds(260);
        timer.IsRepeating = false;
        bool pending = false;
        void DoCommit()
        {
            timer.Stop();
            if (!pending) return;
            pending = false;
            if (canCommit == null || canCommit()) commit((int)Math.Round(slider.Value));
        }
        slider.ValueChanged += (_, e) =>
        {
            if (canCommit != null && !canCommit()) return; // 自适应：滑块禁用态下不动作
            preview((int)Math.Round(e.NewValue));
            pending = true;
            timer.Stop(); timer.Start();
        };
        timer.Tick += (_, _) => DoCommit();
        flyout.Closing += (_, _) => DoCommit();
    }

    // 让子菜单 / 子 Flyout 能溢出应用窗口：FlyoutBase 默认 ShouldConstrainToRootBounds=true → 二级菜单被裁进窗口内
    // （还可能与父级 CommandBarFlyout 的弹出层抢同一层、互相遮挡）。设 false → 走独立 windowed popup（同顶部笔记本
    // 切换器的下拉），能超出窗口、且压在父级之上。图片/表格两个右键菜单的所有子 Flyout / MenuFlyout 都过这个。
    private static T Unbounded<T>(T fb) where T : Microsoft.UI.Xaml.Controls.Primitives.FlyoutBase
    {
        fb.ShouldConstrainToRootBounds = false;
        // 子菜单沿用菜单透明度，参数面板限制透底程度；不改原生悬浮和焦点行为。
        if (fb is MenuFlyout menu && menu.MenuFlyoutPresenterStyle is null)
            menu.MenuFlyoutPresenterStyle = (Style)Application.Current.Resources["EditorSubmenuPresenterStyle"];
        if (fb is Flyout flyout && flyout.FlyoutPresenterStyle is null)
            flyout.FlyoutPresenterStyle = (Style)Application.Current.Resources["EditorInlineColorPresenterStyle"];
        return fb;
    }

    // ===== 宿主侧图片操作 =====

    // ===== 替换图片（右键菜单「替换图片 ▸ 从文件 / 从剪贴板」，对标 Word） =====
    // 仅右键菜单（浮动条不放，按用户要求避免越加越挤）。选/取新图字节 → 落盘到当前笔记 assets → 回传
    // editor.imageOp{op:'replace', src}；web 端换 src 并按「保持原显示框比例 → 居中裁剪」算 crop（见 imageSetup.replaceImage）。
    // 当前笔记取自活动标签（Tag = 绝对路径）；落盘复用粘贴那套（SavePastedImageAsync + 按存储模式）。

    // 活动标签对应的笔记绝对路径（无活动编辑标签 = null）。
    private string? ActiveNoteAbsPath =>
        EditorTabs.SelectedItem is TabViewItem { Tag: string p } && !string.IsNullOrEmpty(p) ? p : null;

    // ===== 插入图片 / 新建图册（格式▸图像 菜单 + Ctrl+Shift+I / Ctrl+Shift+G）=====

    // 菜单「插入图片…」点击 = 快捷键 insertImage 同一逻辑。
    private void OnInsertImage(object sender, RoutedEventArgs e) => _ = InsertImagesFromFilesAsync();
    // 菜单「新建图册」点击 = 快捷键 newGallery 同一逻辑。
    private void OnNewGallery(object sender, RoutedEventArgs e) => InsertEmptyGallery();

    private async Task<(int id, string note)?> CaptureImagePlacementAsync(object options)
    {
        var captured = await _ipcRouter.SendRequestAsync("editor.captureImagePlacement", options);
        if (captured is not { ValueKind: System.Text.Json.JsonValueKind.Object } value ||
            !value.TryGetProperty("id", out var id) || !value.TryGetProperty("noteAbsPath", out var path)) return null;
        var note = path.GetString();
        return string.IsNullOrEmpty(note) ? null : (id.GetInt32(), note);
    }

    private async Task CompleteImagePlacementAsync(int id, List<string> srcs)
    {
        var response = await _ipcRouter.SendRequestAsync("editor.completeImagePlacement", new { id, srcs });
        if (response?.TryGetProperty("applied", out var applied) != true || !applied.GetBoolean())
            ShowOperationNotice("已取消图片插入", "文档或目标选区已经变化，请在目标位置重新插入。", InfoBarSeverity.Informational);
    }

    // 插入图片：多选文件 → 逐个落盘到当前笔记 assets → 核对已捕获的图片会话后提交。
    // web 端 placeImageSrcs 决定落点：选中图册时追加进册、否则单张普通图 / 多张自动成册。
    private async Task InsertImagesFromFilesAsync(int? targetGalleryPos = null)
    {
        if (!InEditorView) return;
        var noteAbs = ActiveNoteAbsPath;
        if (noteAbs is null) return;
        try
        {
            var placement = await CaptureImagePlacementAsync(new { targetGalleryPos });
            if (placement == null) return;
            noteAbs = placement.Value.note;
            var paths = await PickImagePathsAsync();
            if (paths.Count == 0) return; // 用户取消
            var root = _settings.ResolveStorageRoot(noteAbs);
            var mode = _settings.ResolveImageStorageMode(noteAbs);
            var srcs = new List<string>();
            foreach (var path in paths)
            {
                var src = await _fileService.SaveImageFromFileAsync(noteAbs, root, path, mode);
                if (string.IsNullOrEmpty(src)) throw new IOException("图片未能全部保存，已取消插入。");
                srcs.Add(src);
            }
            if (srcs.Count > 0)
                await CompleteImagePlacementAsync(placement.Value.id, srcs);
        }
        catch (Exception ex) { Log.Warning(ex, "插入图片失败"); ShowOperationNotice("插入图片失败", ex.Message, InfoBarSeverity.Warning); }
    }

    // 从资源管理器把图片文件拖进编辑器（EditorHostView 接 XAML Drop 抛 ImagesDropped）：过滤图片 → 逐个落盘到当前
    // 笔记 assets → 经图片落点会话回传 web（命中图册则追加、否则独占一行/多张成册）。
    // WinUI3 未打包应用里 WebView2 转发外部拖放不可靠（一路 ⊘），故改走宿主侧落放，见 EditorHostView 类注释。
    private async void OnEditorImagesDropped(object? sender, Controls.ImagesDroppedEventArgs e)
    {
        if (!InEditorView) return;
        var mdFiles = e.Paths
            .Where(p => p.EndsWith(".md", StringComparison.OrdinalIgnoreCase) && File.Exists(p))
            .ToList();
        if (mdFiles.Count > 0)
        {
            await OpenMarkdownFilesAsync(mdFiles);
            return;
        }

        var noteAbs = ActiveNoteAbsPath;
        if (noteAbs is null) return;
        try
        {
            var placement = await CaptureImagePlacementAsync(new { x = e.X, y = e.Y });
            if (placement == null) return;
            noteAbs = placement.Value.note;
            var root = _settings.ResolveStorageRoot(noteAbs);
            var mode = _settings.ResolveImageStorageMode(noteAbs);
            var srcs = new List<string>();
            foreach (var path in e.Paths)
            {
                var ext = System.IO.Path.GetExtension(path).TrimStart('.').ToLowerInvariant();
                if (!IsSupportedImageExt(ext)) continue; // 只收图片，忽略其它文件
                var src = await _fileService.SaveImageFromFileAsync(noteAbs, root, path, mode);
                if (string.IsNullOrEmpty(src)) throw new IOException("图片未能全部保存，已取消插入。");
                srcs.Add(src);
            }
            if (srcs.Count > 0)
                await CompleteImagePlacementAsync(placement.Value.id, srcs);
        }
        catch (Exception ex) { Log.Warning(ex, "拖入图片失败"); ShowOperationNotice("拖入图片失败", ex.Message, InfoBarSeverity.Warning); }
    }

    // 拖入文件是否为受支持的图片（按扩展名；与显示管道 ContentTypeFor 支持的格式一致）。
    private static bool IsSupportedImageExt(string ext) => ext switch
    {
        "png" or "jpg" or "jpeg" or "gif" or "webp" or "svg" or "bmp" or "ico" or "avif" or "tif" or "tiff" => true,
        _ => false,
    };

    // 新建空图册：web 端插入一个空 imageGroup（占位态，可后续点占位/粘贴/拖图加图）。
    private void InsertEmptyGallery()
    {
        if (!InEditorView) return;
        _ipcRouter.SendNotification("editor.newGallery", new { });
    }

    // 粘贴剪贴板图片（空图册占位「粘贴」按钮 → host.shortcut pasteImage）：复用 Web 的统一原生剪贴板读取入口。
    private Task InsertImageFromClipboardAsync(int? targetGalleryPos = null)
    {
        if (InEditorView) _ipcRouter.SendNotification("editor.pasteImages", new { targetGalleryPos });
        return Task.CompletedTask;
    }

    // 资源管理器复制图片时只提供 StorageItems，不保证同时提供 Bitmap，也不会进入 Win+V 历史。
    // 先按文件列表读取全部受支持图片；没有文件项时再读普通位图。
    private static async Task<List<(byte[] bytes, string ext, string sourceName)>> ReadClipboardImagesAsync(DataPackageView? snapshot = null)
    {
        var result = new List<(byte[] bytes, string ext, string sourceName)>();
        var view = snapshot ?? Clipboard.GetContent();
        if (view.Contains(StandardDataFormats.StorageItems))
        {
            var items = await view.GetStorageItemsAsync();
            foreach (var item in items)
            {
                if (item is not Windows.Storage.StorageFile file || string.IsNullOrEmpty(file.Path)) continue;
                var storageExt = Path.GetExtension(file.Path).TrimStart('.').ToLowerInvariant();
                if (!IsSupportedImageExt(storageExt)) continue;
                result.Add((await File.ReadAllBytesAsync(file.Path), storageExt, file.Name));
            }
            if (result.Count > 0) return result;
        }

        if (!view.Contains(StandardDataFormats.Bitmap)) return result;
        var bmpRef = await view.GetBitmapAsync();
        using var stream = await bmpRef.OpenReadAsync();
        var ext = stream.ContentType switch
        {
            "image/jpeg" => "jpg",
            "image/bmp" => "bmp",
            "image/gif" => "gif",
            "image/webp" => "webp",
            _ => "png",
        };
        var bytes = new byte[stream.Size];
        using var reader = new DataReader(stream);
        await reader.LoadAsync((uint)stream.Size);
        reader.ReadBytes(bytes);
        result.Add((bytes, ext, $"clipboard.{ext}"));
        return result;
    }

    private async Task ReplaceGalleryImagesAsync(int contextId)
    {
        var noteAbs = ActiveNoteAbsPath;
        if (!InEditorView || noteAbs is null) return;
        try
        {
            var paths = await PickImagePathsAsync();
            if (paths.Count == 0) return;
            var root = _settings.ResolveStorageRoot(noteAbs);
            var mode = _settings.ResolveImageStorageMode(noteAbs);
            var srcs = new List<string>();
            foreach (var path in paths)
            {
                var src = await _fileService.SaveImageFromFileAsync(noteAbs, root, path, mode);
                if (string.IsNullOrEmpty(src)) return;
                srcs.Add(src);
            }
            if (ActiveNoteAbsPath == noteAbs)
                _ipcRouter.SendNotification("editor.imageOp", new { op = "replaceMany", contextId, srcs });
        }
        catch (Exception ex) { Log.Warning(ex, "替换图册选中图片失败"); }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr ILCreateFromPathW(string path);
    [DllImport("shell32.dll")]
    private static extern IntPtr ILFindLastID(IntPtr pidl);
    [DllImport("shell32.dll")]
    private static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, [In] IntPtr[] items, uint flags);

    // 每个目录只调用一次 Shell，多张同目录图片在同一窗口内选中。
    private static void RevealImagesInExplorer(string[] paths)
    {
        foreach (var group in paths.Where(File.Exists).Select(Path.GetFullPath).Distinct(StringComparer.OrdinalIgnoreCase)
            .GroupBy(Path.GetDirectoryName, StringComparer.OrdinalIgnoreCase))
        {
            var allocated = new List<IntPtr>();
            try
            {
                var folder = ILCreateFromPathW(group.Key!);
                allocated.Add(folder);
                if (folder == IntPtr.Zero) continue;
                var items = new List<IntPtr>();
                foreach (var path in group)
                {
                    var pidl = ILCreateFromPathW(path);
                    if (pidl == IntPtr.Zero) continue;
                    allocated.Add(pidl);
                    items.Add(ILFindLastID(pidl));
                }
                if (items.Count > 0) Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(folder, (uint)items.Count, items.ToArray(), 0));
            }
            catch (Exception ex) { Log.Warning(ex, "定位图片失败"); }
            finally { foreach (var pidl in allocated) if (pidl != IntPtr.Zero) Marshal.FreeCoTaskMem(pidl); }
        }
    }

    private async Task ReplaceImageFromFileAsync(int contextId)
    {
        if (!InEditorView) return;
        var noteAbs = ActiveNoteAbsPath;
        if (noteAbs is null) return;
        try
        {
            var path = await PickImagePathAsync();
            if (string.IsNullOrEmpty(path)) return; // 用户取消
            var root = _settings.ResolveStorageRoot(noteAbs);
            var mode = _settings.ResolveImageStorageMode(noteAbs);
            var src = await _fileService.SaveImageFromFileAsync(noteAbs, root, path, mode);
            if (ActiveNoteAbsPath == noteAbs)
                _ipcRouter.SendNotification("editor.imageOp", new { op = "replace", src, contextId });
        }
        catch (Exception ex) { Log.Warning(ex, "替换图片(从文件)失败"); }
    }

    // 落盘 + 回传新 src（两个来源共用）。
    private async Task ApplyReplaceAsync(string noteAbs, byte[] bytes, string ext, string? sourceName, int contextId)
    {
        var root = _settings.ResolveStorageRoot(noteAbs);
        var mode = _settings.ResolveImageStorageMode(noteAbs);
        var src = await _fileService.SavePastedImageAsync(
            noteAbs, root, bytes, ext, sourceName, mode);
        if (ActiveNoteAbsPath == noteAbs)
            _ipcRouter.SendNotification("editor.imageOp", new { op = "replace", src, contextId });
    }

    // 复制图片路径用 FileTree 的 CopyTextToClipboard（纯文本复制），不再重复定义。

}
