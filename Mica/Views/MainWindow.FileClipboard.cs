using System.Text.Json;
using Microsoft.UI.Xaml.Controls;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
using Serilog;

namespace Mica;

public sealed partial class MainWindow
{
    private const string FileTransferFormat = "Mica.FileTransfer.v1";
    private sealed record FileClipboardEntry(string Path, string SourceRoot, bool RequiresReview = false);
    private sealed record FileTransferMetadata(int Version, FileClipboardEntry[] Entries);
    private sealed record FileTransferResult(FileClipboardEntry Entry, string Status, string? Destination, string? Reason);
    private bool _fileTransferRunning;
    private bool _fileCutPending;
    private Task<bool> _pendingFileCopy = Task.FromResult(true);

    private void ClipboardCopy(bool cut)
    {
        var root = _fileService.CurrentFolder;
        if (root is null) return;
        var entries = TopLevelSelection().Select(n => _fileService.ResolveFullPath(n.RelPath))
            .Where(p => p != null).Select(p => new FileClipboardEntry(Path.GetFullPath(p!), ResolveTransferSourceRoot(p!, root))).ToList();
        if (entries.Count > 0) _pendingFileCopy = CopyFilesAsync(entries, cut);
    }

    private async Task<bool> CopyFilesAsync(List<FileClipboardEntry> entries, bool cut)
    {
        var version = ++_clipboardWriteVersion;
        _fileCutPending = cut;
        var sequence = GetClipboardSequenceNumber();
        try
        {
            // 不因刷新编辑器而重新创建已被外部删除的源文件。
            if (entries.Any(e => !File.Exists(e.Path) && !Directory.Exists(e.Path)))
                throw new FileNotFoundException("选中的源文件已不存在，请刷新文件树后重新选择。");
            // 给资源管理器的文件也必须包含当前编辑的最新内容。
            if (!await FlushActiveEditorBeforePathChangesAsync(entries.Select(e => e.Path)))
                throw new IOException("当前笔记未能保存，未更新剪贴板。");
            await WriteFileClipboardAsync(entries, cut, sequence, version);
            if (cut) ShowOperationNotice("", $"已剪切 {entries.Count} 项。选好目标后粘贴，或在文件树中按 Esc 取消剪切。", InfoBarSeverity.Informational);
            return true;
        }
        catch (Exception ex)
        {
            if (version != _clipboardWriteVersion) return false; // 已被 Esc 或更新的复制操作取消。
            Log.Warning(ex, "File clipboard copy failed");
            ShowOperationNotice("复制未完成", ex.Message, InfoBarSeverity.Error);
            return false;
        }
        finally { if (version == _clipboardWriteVersion) _fileCutPending = false; }
    }

    private bool CanCancelFileCut()
    {
        if (_fileTransferRunning) return false;
        if (_fileCutPending) return true;
        try
        {
            var content = Clipboard.GetContent();
            return content.Contains(FileTransferFormat) && content.RequestedOperation == DataPackageOperation.Move;
        }
        catch { return false; }
    }

    private void CancelFileCut()
    {
        if (!CanCancelFileCut()) return;
        try
        {
            ++_clipboardWriteVersion;
            _fileCutPending = false;
            var content = Clipboard.GetContent();
            // 只取消 Mica 的文件剪切，不清除用户后来在其他应用复制的内容。
            if (content.Contains(FileTransferFormat) && content.RequestedOperation == DataPackageOperation.Move) Clipboard.Clear();
            _pendingFileCopy = Task.FromResult(true);
            _ = RefreshCutAppearanceAsync();
            ShowOperationNotice("", "已取消剪切，源文件保持原位。", InfoBarSeverity.Informational);
        }
        catch (Exception ex) { ShowOperationNotice("取消剪切未完成", ex.Message, InfoBarSeverity.Warning); }
    }

    private async Task WriteFileClipboardAsync(List<FileClipboardEntry> entries, bool cut, uint expectedSequence, long? version = null)
    {
        var items = new List<IStorageItem>();
        foreach (var entry in entries)
        {
            if (Directory.Exists(entry.Path)) items.Add(await StorageFolder.GetFolderFromPathAsync(entry.Path));
            else items.Add(await StorageFile.GetFileFromPathAsync(entry.Path));
        }
        if (GetClipboardSequenceNumber() != expectedSequence || (version != null && version != _clipboardWriteVersion))
            throw new IOException("剪贴板已被新的复制操作更新，已取消旧操作。");
        if (items.Count == 0) { Clipboard.Clear(); return; }
        var package = new DataPackage { RequestedOperation = cut ? DataPackageOperation.Move : DataPackageOperation.Copy };
        package.SetStorageItems(items);
        // 自定义格式仅补充来源根。文件列表和复制/移动意图始终从系统标准格式读取。
        package.SetData(FileTransferFormat, JsonSerializer.Serialize(new FileTransferMetadata(1, entries.ToArray())));
        Clipboard.SetContent(package);
        Clipboard.Flush();
    }

    private async Task PasteIntoAsync(string targetDir)
    {
        var targetRoot = _fileService.CurrentFolder;
        if (!await _pendingFileCopy) return; // 等待保存和复制成功，禁止误粘贴上一次的内容。
        if (targetRoot is null) return;
        if (_fileTransferRunning) { ShowOperationNotice("正在处理文件", "请等待当前文件操作完成。", InfoBarSeverity.Informational); return; }
        // 在任何 await 之前固定目标，切换工作区不改变这次粘贴的位置。
        targetRoot = Path.GetFullPath(targetRoot);
        try
        {
            var sequence = GetClipboardSequenceNumber();
            var clipboardVersion = _clipboardWriteVersion;
            var content = Clipboard.GetContent();
            if (!content.Contains(StandardDataFormats.StorageItems))
            {
                ShowOperationNotice("无法粘贴文件", "剪贴板中没有文件或文件夹。", InfoBarSeverity.Informational);
                return;
            }
            var metadata = new Dictionary<string, FileClipboardEntry>(StringComparer.OrdinalIgnoreCase);
            if (content.Contains(FileTransferFormat))
            {
                try
                {
                    var json = await content.GetDataAsync(FileTransferFormat) as string;
                    var data = json == null ? null : JsonSerializer.Deserialize<FileTransferMetadata>(json);
                    if (data?.Version == 1 && data.Entries != null)
                        foreach (var item in data.Entries)
                            if (Path.IsPathFullyQualified(item.Path) && Path.IsPathFullyQualified(item.SourceRoot))
                                metadata[Path.GetFullPath(item.Path)] = item;
                }
                catch (Exception ex) { Log.Debug(ex, "Ignoring invalid file clipboard metadata"); }
            }
            var storage = await content.GetStorageItemsAsync();
            var entries = new List<FileClipboardEntry>();
            foreach (var item in storage)
            {
                if (string.IsNullOrEmpty(item.Path)) throw new IOException("剪贴板包含没有本地路径的虚拟文件，请先将它保存到磁盘。");
                var path = Path.GetFullPath(item.Path);
                var root = metadata.TryGetValue(path, out var saved) && IsPathUnder(saved.SourceRoot, path) && !PathsEqual(saved.SourceRoot, path)
                    ? saved.SourceRoot : ResolveTransferSourceRoot(path, targetRoot);
                entries.Add(new FileClipboardEntry(path, root, saved?.RequiresReview ?? false));
            }
            // 只在明确请求移动时移动；链接等其他意图不擅自当成剪切。
            var move = content.RequestedOperation == DataPackageOperation.Move;
            var results = await TransferFilesAsync(entries, targetRoot, targetDir, !move);
            if (results == null) return;
            if (move && results.Any(r => r.Status == "success" || r.Entry.RequiresReview) && GetClipboardSequenceNumber() == sequence && clipboardVersion == _clipboardWriteVersion)
            {
                var remaining = results.Where(r => r.Status != "success").Select(r => r.Entry).ToList();
                try
                {
                    if (remaining.Count == 0)
                    {
                        // 只有整批成功才向来源报告移动完成，不能让来源程序误删未完成项目。
                        content.ReportOperationCompleted(DataPackageOperation.Move);
                        if (GetClipboardSequenceNumber() == sequence) Clipboard.Clear();
                    }
                    else await WriteFileClipboardAsync(remaining, true, sequence, clipboardVersion);
                }
                catch (Exception ex)
                {
                    Log.Warning(ex, "Unable to update remaining cut entries");
                    ShowOperationNotice("文件已处理，剪贴板未能更新", "请重新选择未完成的源文件后剪切，避免重复操作。" + ex.Message, InfoBarSeverity.Warning);
                }
            }
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "File clipboard paste failed");
            ShowOperationNotice("粘贴未完成", ex.Message, InfoBarSeverity.Error);
        }
    }

    private string ResolveTransferSourceRoot(string path, string? workspaceRoot = null)
    {
        path = Path.GetFullPath(path);
        var registered = _settings.ResolveStorageRoot(path);
        if (registered != null && !PathsEqual(registered, path)) return registered;
        if (workspaceRoot != null && IsPathUnder(workspaceRoot, path) && !PathsEqual(workspaceRoot, path)) return workspaceRoot;
        // 外部资源管理器没有 Mica 来源信息；在祖先目录寻找现有集中式资产根。
        var parent = Path.GetDirectoryName(path) ?? throw new IOException("不支持复制磁盘根目录。");
        for (var dir = parent; !string.IsNullOrEmpty(dir); dir = Path.GetDirectoryName(dir))
            if (Directory.Exists(Path.Combine(dir, ".mica", "assets"))) return dir;
        return parent;
    }

    private static bool SystemClipboardHasFiles()
    {
        try { return Clipboard.GetContent().Contains(StandardDataFormats.StorageItems); }
        catch { return false; }
    }
    private bool CanPaste() => !_fileTransferRunning && (!_pendingFileCopy.IsCompleted || SystemClipboardHasFiles());

    private async Task<List<FileTransferResult>?> TransferFilesAsync(List<FileClipboardEntry> entries, string targetRoot, string targetDir, bool isCopy)
    {
        if (_fileTransferRunning) { ShowOperationNotice("正在处理文件", "请等待当前文件操作完成。", InfoBarSeverity.Informational); return null; }
        _fileTransferRunning = true;
        var results = new List<FileTransferResult>();
        var editorWasEnabled = EditorHost.IsEnabled;
        var editorLocked = false;
        try
        {
            targetRoot = Path.GetFullPath(targetRoot);
            targetDir = (targetDir ?? "").Replace('\\', '/').Trim('/');
            var targetAbs = Path.GetFullPath(Path.Combine(targetRoot, targetDir));
            if (!PathsEqual(targetRoot, targetAbs) && !IsPathUnder(targetRoot, targetAbs)) throw new IOException("目标目录不在发起操作的工作区内。");
            if (!Directory.Exists(targetAbs)) throw new DirectoryNotFoundException("目标文件夹已不存在，请重新选择目标。");
            entries = entries.DistinctBy(e => e.Path, StringComparer.OrdinalIgnoreCase).ToList();
            entries = entries.Where(e => !entries.Any(parent => parent != e && Directory.Exists(parent.Path) && IsPathUnder(parent.Path, e.Path))).ToList();
            if (!isCopy || entries.Any(e => PathChangeAffectsActiveTab(e.Path, Directory.Exists(e.Path))))
            {
                editorLocked = true;
                EditorHost.IsEnabled = false;
            }
            var existingSources = entries.Where(e => !e.RequiresReview && (File.Exists(e.Path) || Directory.Exists(e.Path))).Select(e => e.Path);
            if (!await FlushActiveEditorBeforePathChangesAsync(existingSources)) throw new IOException("当前笔记未保存，已取消文件操作。");
            foreach (var entry in entries)
            {
                if (entry.RequiresReview)
                { results.Add(new(entry, "failed", null, "上次移动的目标已完整生成，但源未完全清除；请检查源和目标，处理后重新剪切。")); continue; }
                var source = Path.GetFullPath(entry.Path);
                var isDir = Directory.Exists(source);
                if (PathsEqual(source, targetAbs) || (isDir && IsPathUnder(source, targetAbs)))
                { results.Add(new(entry, "skipped", null, "不能放入自身或自己的子文件夹")); continue; }
                if (!isCopy && PathsEqual(Path.GetDirectoryName(source), targetAbs))
                { results.Add(new(entry, "skipped", null, "源文件已在目标目录中。")); continue; }
                try
                {
                    var destRel = await _fileService.TransferEntryAsync(source, entry.SourceRoot, targetDir, isCopy, destinationRoot: targetRoot);
                    var destAbs = Path.GetFullPath(Path.Combine(targetRoot, destRel));
                    results.Add(new(entry, "success", destAbs, null));
                    try
                    {
                        string? activeMoved = isCopy ? null : await RetargetTabsUnderAsync(source, destAbs, isDir);
                        // 只修改当前仍展示的目录树；磁盘目标已经固定，不追随工作区切换。
                        if (PathsEqual(_fileService.CurrentFolder, targetRoot))
                        {
                            if (!isCopy && ToCurrentRel(source) is { } rel && FindNodeByRel(rel) is { } srcNode)
                            {
                                if (ReferenceEquals(_activeNode, srcNode)) _activeNode = null;
                                _selection.Remove(srcNode);
                                FlatRemoveNode(srcNode);
                                CollectionForDir(ParentDir(rel)).Remove(srcNode);
                            }
                            InsertNewEntry(targetDir, destRel);
                        }
                        if (activeMoved != null)
                        {
                            SetActiveFile(activeMoved);
                            await ReloadOpenTabAsync(activeMoved);
                        }
                    }
                    catch (Exception uiError) { Log.Warning(uiError, "File transferred but UI refresh failed: {Destination}", destAbs); }
                }
                catch (Mica.Services.FileService.FileTransferCleanupException ex)
                {
                    Log.Error(ex, "Source cleanup incomplete");
                    results.Add(new(entry with { RequiresReview = true }, "failed", ex.DestinationPath, ex.Message));
                    if (PathsEqual(_fileService.CurrentFolder, targetRoot))
                        InsertNewEntry(targetDir, Path.GetRelativePath(targetRoot, ex.DestinationPath).Replace('\\', '/'));
                }
                catch (Exception ex)
                {
                    Log.Error(ex, "Transfer failed: {Source} -> {Target}", source, targetAbs);
                    results.Add(new(entry, "failed", null, ex.Message));
                }
            }
            var success = results.Count(r => r.Status == "success");
            var skipped = results.Count(r => r.Status == "skipped");
            var failed = results.Count(r => r.Status == "failed");
            foreach (var issue in results.Where(r => r.Status != "success"))
                Log.Warning("File transfer {Status}: {Path}: {Reason}", issue.Status, issue.Entry.Path, issue.Reason);
            var action = isCopy ? "复制" : "移动";
            var destinationName = _settings.FindNotebookByPath(targetAbs)?.Name ?? Path.GetFileName(targetAbs);
            var completed = results.Where(r => r.Status == "success").ToList();
            var subject = completed.Count == 1 ? $"「{Path.GetFileName(completed[0].Entry.Path)}」" : $"{success} 项";
            var message = success > 0 ? $"成功{action}{subject}到「{destinationName}」文件夹。" : "";
            foreach (var issue in results.Where(r => r.Status != "success").Take(5))
                message += (message.Length > 0 ? "\n" : "") + $"未{action}「{Path.GetFileName(issue.Entry.Path)}」：{issue.Reason}";
            if (skipped + failed > 5) message += "\n其余详情已写入日志。";
            ShowOperationNotice("", message, failed > 0 ? (success > 0 ? InfoBarSeverity.Warning : InfoBarSeverity.Error) : success > 0 ? InfoBarSeverity.Success : InfoBarSeverity.Informational);
            return results;
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "File transfer cancelled");
            ShowOperationNotice("文件操作未完成", ex.Message, InfoBarSeverity.Error);
            return null;
        }
        finally { if (editorLocked) EditorHost.IsEnabled = editorWasEnabled; _fileTransferRunning = false; }
    }

    private void OnFileClipboardChanged(object? sender, object e) =>
        DispatcherQueue.TryEnqueue(() => {
            if (_pendingFileCopy.IsCompleted) _pendingFileCopy = Task.FromResult(true);
            _ = RefreshCutAppearanceAsync();
        });

    // 只从系统包推导剪切外观，不保存另一份可粘贴数据。
    private async Task RefreshCutAppearanceAsync()
    {
        var sequence = GetClipboardSequenceNumber();
        var paths = new List<string>();
        try
        {
            var content = Clipboard.GetContent();
            if (content.Contains(StandardDataFormats.StorageItems) && content.RequestedOperation == DataPackageOperation.Move)
                paths.AddRange((await content.GetStorageItemsAsync()).Select(i => i.Path).Where(p => !string.IsNullOrEmpty(p)));
        }
        catch { /* 剪贴板暂不可读时取消淡化，粘贴本身会显示错误。 */ }
        if (sequence != GetClipboardSequenceNumber()) return;
        foreach (var node in _treeRoots.SelectMany(n => new[] { n }.Concat(Descendants(n))))
        {
            var full = _fileService.ResolveFullPath(node.RelPath);
            node.IsCut = full is not null && paths.Any(p => string.Equals(p, full, StringComparison.OrdinalIgnoreCase)
                || full.StartsWith(p.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase));
        }
    }

    // 文件操作提示文案集中在这里与 TransferFilesAsync 末尾，便于修改措辞。
    private void ShowDeleteResult(IReadOnlyList<Mica.Models.FileNode> deleted, bool permanent)
    {
        var subject = deleted.Count == 1 ? $"「{deleted[0].Name}」" : $"{deleted.Count} 项";
        ShowOperationNotice("", permanent ? $"成功永久删除{subject}。" : $"成功将{subject}移到回收站。", InfoBarSeverity.Success);
    }

    private void ShowOperationNotice(string title, string message, InfoBarSeverity severity)
    {
        if (_saveInfoTimer is null)
        {
            _saveInfoTimer = DispatcherQueue.CreateTimer();
            _saveInfoTimer.IsRepeating = false;
            _saveInfoTimer.Tick += (_, _) => SaveInfoBar.IsOpen = false;
        }
        _saveInfoTimer.Stop();
        _saveInfoTimer.Interval = TimeSpan.FromSeconds(5);
        SaveInfoBar.Title = title;
        SaveInfoBar.Message = message;
        SaveInfoBar.Severity = severity;
        SaveInfoBar.IsOpen = true;
        _saveInfoTimer.Start();
    }
}
