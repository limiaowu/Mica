using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Services;
using Mica.Views;

namespace Mica;

public sealed partial class MainWindow
{
    private ExportPanel? _exportPanel;
    private void OpenExport(IEnumerable<string> paths, string? format = null)
    {
        if (_exportPanel is not null) { _exportPanel.Activate(); return; }
        if (!EditorHost.IsReady) { _ = ShowMessageAsync("暂时无法导出", "编辑器浏览器尚未就绪，请稍后重试。"); return; }
        var known = OpenDocumentPaths().Concat(_fileService.CurrentFolder is { } folder ? new[] { folder } : Array.Empty<string>()).ToArray();
        var window = new ExportPanel(_settings, paths, CaptureExportBodiesAsync, EditorHost.CoreEnvironment, this, known, format);
        _exportPanel = window;
        window.Closed += (_, _) => { if (_exportPanel == window) _exportPanel = null; };
        window.Activate();
    }
    private async Task<Dictionary<string, string>> CaptureExportBodiesAsync(IReadOnlyList<string> paths)
    {
        string? activePath = null, activeBody = null;
        if (_webReady && EditorTabs.SelectedItem is TabViewItem { Tag: string current } && paths.Contains(current, StringComparer.OrdinalIgnoreCase))
        {
            var version = _tabLoadVersion;
            var snapshot = await _ipcRouter.SendRequestAsync("editor.documentSnapshot", new { }, 15000);
            if (version != _tabLoadVersion) throw new IOException("笔记正在切换，请重新预检导出。");
            if (snapshot is { } value && value.TryGetProperty("relPath", out var path) && string.Equals(path.GetString(), current, StringComparison.OrdinalIgnoreCase))
            { activePath = current; activeBody = value.GetProperty("body").GetString(); }
        }
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in paths)
        {
            // 先验证磁盘冲突；当前页再用同步捕获的最新输入覆盖防抖会话值。
            var body = await DocumentSessions.ReadForExportAsync(path);
            result[path] = string.Equals(path, activePath, StringComparison.OrdinalIgnoreCase) ? activeBody ?? body : body;
        }
        return result;
    }
    private void OnExportClick(object sender, RoutedEventArgs e) => OpenExport(EditorTabs.SelectedItem is TabViewItem { Tag: string path } ? [path] : []);
    private MenuFlyoutSubItem ExportFileMenu(string path)
    {
        var menu = new MenuFlyoutSubItem { Text = "导出为", Icon = Mica.Controls.FileIcons.Create("export") };
        foreach (var format in new[] { "Markdown", "Word", "PDF", "HTML" })
        {
            var item = new MenuFlyoutItem { Text = format == "Markdown" ? "Markdown 文件夹" : format + " 文档" };
            item.Click += (_, _) => OpenExport([path], format); menu.Items.Add(item);
        }
        return menu;
    }
    private void AddExportMenu(MenuFlyout flyout, IEnumerable<string> paths)
    {
        var captured = paths.ToArray();
        if (captured.Length == 1 && File.Exists(captured[0])) flyout.Items.Add(ExportFileMenu(captured[0]));
        else { var item = new MenuFlyoutItem { Text = "导出", Icon = Mica.Controls.FileIcons.Create("export") }; item.Click += (_, _) => OpenExport(captured); flyout.Items.Add(item); }
    }
    private async void OnRestoreExportClick(object sender, RoutedEventArgs e)
    {
        try
        {
            var root = await PickFolderPathAsync(); if (root is null) return;
            var manifestPath = Path.Combine(root, "mica-export.json");
            if (!File.Exists(manifestPath)) throw new IOException("请选择包含 mica-export.json 的导出根目录。");
            var manifest = JsonSerializer.Deserialize<ExportService.Manifest>(await File.ReadAllTextAsync(manifestPath));
            if (manifest is null || manifest.Version != 1 || manifest.Notebooks is null) throw new IOException("无法识别此导出清单版本。");
            if (manifest.Notebooks.Count == 0) { await ShowMessageAsync("没有笔记本记录", "这个导出来自普通文件或文件夹。可以直接打开文件夹，再将需要的目录设为笔记本。"); return; }
            foreach (var info in manifest.Notebooks)
            {
                var folder = ExportService.CheckedPath(root, info.Relative);
                if (!Directory.Exists(folder)) throw new IOException($"笔记本目录不存在：{info.Relative}");
                for (var dir = new DirectoryInfo(folder); dir is not null && ExportService.Under(dir.FullName, root); dir = dir.Parent)
                    if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("不能从符号链接导入笔记本。");
                if (info.Cover is { } cover && !File.Exists(ExportService.CheckedPath(root, cover))) throw new IOException("笔记本封面缺失。");
                if (info.CoverSource is { } source && !File.Exists(ExportService.CheckedPath(root, source))) throw new IOException("笔记本封面工作图缺失。");
            }
            var dialog = new Mica.Controls.CompactContentDialog { XamlRoot = Content.XamlRoot, Title = "导入笔记本",
                Content = $"发现 {manifest.Notebooks.Count} 个笔记本。\n\n在此导入：将当前目录注册到 Mica；已注册的相同路径直接复用。\n复制到新位置：保留现有笔记本，创建独立副本。\n\n图片继续使用导出后的布局，不自动覆盖或合并现有笔记本。",
                PrimaryButtonText = "在此导入", SecondaryButtonText = "复制到新位置", CloseButtonText = "取消" };
            var choice = await dialog.ShowAsync(); if (choice == ContentDialogResult.None) return;
            if (choice == ContentDialogResult.Secondary)
            {
                var parent = await PickFolderPathAsync(); if (parent is null) return;
                if (ExportService.Under(parent, root)) throw new IOException("导入位置不能在导出目录内部。");
                var destination = ExportService.UniqueDirectory(parent, "Mica 导入");
                await ExportService.CommitTreeAsync(root, destination, CancellationToken.None); root = destination;
            }
            var added = 0; var reused = 0;
            foreach (var info in manifest.Notebooks)
            {
                var folder = ExportService.CheckedPath(root, info.Relative);
                if (_settings.FindNotebookByPath(folder) is not null) { reused++; continue; }
                // 新清单包含工作图及构图参数；旧清单的封面先规范化为受控工作图和显示图。
                using var draft = new NotebookCoverService.Draft();
                NotebookCoverService.Files? files = null;
                var id = Guid.NewGuid().ToString("N");
                if (info.Cover is { } cover)
                {
                    var sourcePath = ExportService.CheckedPath(root, info.CoverSource ?? cover);
                    var working = await NotebookCoverService.PrepareAsync(sourcePath, draft, CancellationToken.None);
                    var crop = info.CoverSource is not null ? info.CoverCrop ?? new() : new Mica.Models.NotebookCoverCrop();
                    var display = await NotebookCoverService.RenderAsync(working, crop, draft, CancellationToken.None);
                    files = await NotebookCoverService.InstallAsync(id, display, working.Path, crop, CancellationToken.None);
                }
                // 解码期间用户可能已经注册了此目录；不能把新建身份覆盖到现有笔记本上。
                if (_settings.FindNotebookByPath(folder) is not null)
                {
                    if (files is not null) NotebookCoverService.Cleanup([files.Display, files.Source], _settings.Notebooks);
                    reused++; continue;
                }
                var nb = _settings.AddOrGetNotebook(folder);
                nb.Id = id;
                nb.Name = info.Name; nb.Description = info.Description;
                nb.CoverImagePath = files?.Display; nb.CoverSourcePath = files?.Source; nb.CoverCrop = files?.Crop;
                if (!_settings.TrySave())
                {
                    _settings.RemoveNotebook(nb);
                    if (files is not null) NotebookCoverService.Cleanup([files.Display, files.Source], _settings.Notebooks);
                    throw new IOException("无法保存导入的笔记本信息。");
                }
                added++;
            }
            _settings.Save();
            await ShowMessageAsync("导入完成", $"新增 {added} 个笔记本，复用 {reused} 个已注册笔记本。\n现有笔记内容未被覆盖。");
        }
        catch (Exception ex) { await ShowMessageAsync("无法导入笔记本", ex.Message); }
    }
}
