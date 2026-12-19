using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.Storage.Pickers;
using Mica.Models;
using Mica.Services;
using Serilog;

namespace Mica;

// Part of the MainWindow partial class. Loose documents, draft files, Save As.
public sealed partial class MainWindow
{
    private enum DocumentSaveAction { Notebook, Disk, Discard, Cancel }

    private Microsoft.UI.Dispatching.DispatcherQueueTimer? _saveInfoTimer;
    private bool _documentOperation;

    private sealed record DocumentSaveChoice(
        DocumentSaveAction Action,
        string? NotebookId,
        string? FolderPath,
        string FileName);

    private sealed record SaveFolderItem(string Name, string FullPath)
    {
        public override string ToString() => Name;
    }

    private async Task CreateDraftNoteAsync()
    {
        try
        {
            var root = _settings.EnsureDraftFolder();
            var path = DedupeDraftPath(root);
            await _fileService.WriteFileAsync(path, "");
            NavigateTo(new ViewState(ViewKind.Files, null));
            await OpenNoteAsync(path, focusAfterLoad: true);
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Failed to create draft note");
            await ShowMessageAsync("新建文件失败", ex.Message);
        }
    }

    private static string DedupeDraftPath(string root)
    {
        var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
        var baseName = $"未命名-{stamp}";
        for (var i = 0; ; i++)
        {
            var name = i == 0 ? $"{baseName}.md" : $"{baseName}-{i + 1}.md";
            var path = Path.Combine(root, name);
            if (!File.Exists(path)) return path;
        }
    }

    private async Task OpenMarkdownFileAsync(string path)
    {
        try
        {
            if (!File.Exists(path) || !path.EndsWith(".md", StringComparison.OrdinalIgnoreCase))
                return;

            NavigateTo(new ViewState(CurrentEditorViewKind, null));
            await OpenNoteAsync(Path.GetFullPath(path));
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Failed to open markdown file: {Path}", path);
            await ShowMessageAsync("打开文件失败", ex.Message);
        }
    }

    private async Task OpenMarkdownFilesAsync(IEnumerable<string> paths)
    {
        var files = paths
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .Select(p => Path.GetFullPath(p))
            .Where(p => File.Exists(p) && p.EndsWith(".md", StringComparison.OrdinalIgnoreCase))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (files.Count == 0) return;

        NavigateTo(new ViewState(ViewKind.Files, null));
        foreach (var file in files)
            await OpenNoteAsync(file);
    }

    public void OpenMarkdownFilesFromShell(IEnumerable<string> paths)
    {
        var files = paths
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .Select(p => Path.GetFullPath(p))
            .Where(p => File.Exists(p) && p.EndsWith(".md", StringComparison.OrdinalIgnoreCase))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (files.Count == 0) return;

        DispatcherQueue.TryEnqueue(() =>
        {
            NavigateTo(new ViewState(ViewKind.Files, null));
            if (_webReady)
            {
                _ = OpenMarkdownFilesAsync(files);
                return;
            }

            var pending = _pendingRestoreFiles ?? [];
            foreach (var file in files)
                if (!pending.Contains(file, StringComparer.OrdinalIgnoreCase))
                    pending.Add(file);
            _pendingRestoreFiles = pending;
            _pendingActiveFile = files[0];
        });
    }

    private async void OnNewFileClick(object sender, RoutedEventArgs e) => await CreateDraftNoteAsync();

    private async void OnOpenFileClick(object sender, RoutedEventArgs e)
    {
        var path = await PickMarkdownPathAsync();
        if (path is not null) await OpenMarkdownFileAsync(path);
    }

    private async void OnSaveAs(object sender, RoutedEventArgs e)
    {
        if (!InEditorView) return;
        await SaveActiveDocumentAsAsync();
    }

    private async Task<bool> SaveCurrentEditorAsync()
    {
        if (EditorTabs.SelectedItem is not TabViewItem { Tag: string expectedPath }) return true;
        try
        {
            await _ipcRouter.SendRequestAsync("editor.save", new { expectedPath });
            return true;
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Failed to flush editor before file operation");
            await ShowMessageAsync("保存失败", $"当前内容尚未成功写入磁盘。\n\n原因：{ex.Message}\n\n若提示拒绝访问，请检查原文件的只读属性和写入权限。可以将当前内容复制到新文档，再保存到自己的笔记目录。");
            return false;
        }
    }

    private async Task<bool> SaveActiveDocumentAsAsync()
    {
        if (_documentOperation || _closingDocuments || _conflictDialogOpen || _pendingDocumentLoads > 0) return false;
        _documentOperation = true;
        var enabled = EditorHost.IsEnabled;
        EditorHost.IsEnabled = false;
        try { return await SaveActiveDocumentAsCoreAsync(); }
        finally { EditorHost.IsEnabled = enabled; _documentOperation = false; _ = DrainShellRequestsAsync(); }
    }

    private async Task<bool> SaveActiveDocumentAsCoreAsync()
    {
        if (EditorTabs.SelectedItem is not TabViewItem { Tag: string srcPath }) return false;
        if (!await CaptureActiveDocumentAsync()) return false;
        var conflicts = await DocumentSessions.CheckAsync(OpenDocumentPaths());
        if (conflicts.FirstOrDefault(c => SameDocument(c.Path, srcPath)) is { } conflict)
        {
            await SaveConflictCopyAsync(conflict);
            return true;
        }
        if (!await SaveCurrentEditorAsync()) return false;

        var defaultName = GetSuggestedSaveName(srcPath);
        var choice = await AskDocumentSaveChoiceAsync(
            "保存文件",
            "选择这个 Markdown 文件要保存到哪里。",
            srcPath,
            allowDiscard: false);
        if (choice.Action == DocumentSaveAction.Cancel) return false;

        try
        {
            return await SaveDocumentWithChoiceAsync(srcPath, choice, defaultName, retargetOpenTab: true);
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Save As failed: {Source}", srcPath);
            await ShowMessageAsync("另存为失败", ex.Message);
            return false;
        }
    }

    private async Task<bool> SaveDocumentWithChoiceAsync(
        string srcPath, DocumentSaveChoice choice, string defaultName, bool retargetOpenTab)
    {
        if (choice.Action == DocumentSaveAction.Cancel) return false;
        if (choice.Action == DocumentSaveAction.Discard)
        {
            await DeleteDraftFileAsync(srcPath);
            return true;
        }

        string? destPath;
        string? destRoot;
        if (choice.Action == DocumentSaveAction.Disk)
        {
            var suggestedName = string.IsNullOrWhiteSpace(choice.FileName) ? defaultName : choice.FileName;
            destPath = await PickSaveMarkdownPathAsync(suggestedName);
            if (destPath is null) return false;
            if (!destPath.EndsWith(".md", StringComparison.OrdinalIgnoreCase))
                destPath += ".md";
            destRoot = _settings.ResolveStorageRoot(destPath) ?? Path.GetDirectoryName(destPath)!;
        }
        else
        {
            var notebook = _settings.Notebooks.FirstOrDefault(n => n.Id == choice.NotebookId);
            if (notebook is null) return false;

            var destinationFolder = string.IsNullOrWhiteSpace(choice.FolderPath)
                ? notebook.Path
                : Path.GetFullPath(choice.FolderPath);
            if (!Directory.Exists(destinationFolder) || !IsPathUnder(notebook.Path, destinationFolder))
                throw new DirectoryNotFoundException("选择的笔记本目录已不存在，请重新选择。");

            destRoot = notebook.Path;
            destPath = DedupeFilePath(Path.Combine(destinationFolder, EnsureMarkdownFileName(choice.FileName)));
        }

        var srcRoot = _settings.ResolveStorageRoot(srcPath) ?? Path.GetDirectoryName(srcPath)!;
        if (!SameDocument(srcPath, destPath) &&
            (DocumentSessions.HasRecovery(destPath) || OpenDocumentPaths().Any(p => SameDocument(p, destPath))))
            throw new IOException("目标文件已打开或有待恢复内容，请选择其他路径。");
        // 文件选择期间磁盘可能已变化，不能把旧副本当作已保存的当前内容。
        if ((await DocumentSessions.CheckAsync(OpenDocumentPaths())).Any(c => SameDocument(c.Path, srcPath)))
            throw new IOException("源文件在保存期间发生变化，请先处理冲突，再另存为。");
        var moveSource = _settings.IsDraftPath(srcPath);
        if (moveSource && !SameDocument(srcPath, destPath))
            await DocumentSessions.CompleteInternalRemovalAsync(srcPath,
                () => _fileService.SaveNoteAsAsync(srcPath, srcRoot, destPath, destRoot, true));
        else
            await _fileService.SaveNoteAsAsync(srcPath, srcRoot, destPath, destRoot, false);

        // 草稿另存为会搬走原文件，星标随实际移动更新；普通另存副本仍指向原文件。
        if (moveSource && !SameDocument(srcPath, destPath))
            _settings.RetargetNavigationPaths(srcPath, destPath, isDirectory: false);

        if (retargetOpenTab)
        {
            RetargetSavedAsTab(srcPath, destPath);
            await _documentLoadGate.WaitAsync();
            try
            {
                await DocumentSessions.ForgetAsync(destPath);
                if (!_closingDocuments && EditorTabs.SelectedItem is TabViewItem { Tag: string selected } && SameDocument(selected, destPath))
                {
                    ++_tabLoadVersion;
                    var document = await DocumentSessions.OpenAsync(destPath);
                    await SendEditorDocument(document);
                    if (EditorTabs.SelectedItem is TabViewItem { Tag: string current } && SameDocument(current, destPath))
                        SetActiveFile(destPath);
                }
            }
            finally { _documentLoadGate.Release(); }
        }

        PersistOpenTabs();
        if (_fileService.CurrentFolder is not null && IsPathUnder(_fileService.CurrentFolder, destPath))
            RefreshTree();
        ShowSaveSucceeded(destPath);
        return true;
    }

    private void ShowSaveSucceeded(string path)
    {
        if (_saveInfoTimer is null)
        {
            _saveInfoTimer = DispatcherQueue.CreateTimer();
            _saveInfoTimer.Interval = TimeSpan.FromSeconds(4);
            _saveInfoTimer.IsRepeating = false;
            _saveInfoTimer.Tick += (_, _) => SaveInfoBar.IsOpen = false;
        }

        _saveInfoTimer.Stop();
        SaveInfoBar.Title = "保存成功";
        SaveInfoBar.Severity = InfoBarSeverity.Success;
        SaveInfoBar.Message = Path.GetFullPath(path);
        SaveInfoBar.IsOpen = true;
        _saveInfoTimer.Start();
    }

    private static string GetSuggestedSaveName(string path)
    {
        var stem = Path.GetFileNameWithoutExtension(path);
        return stem.StartsWith("未命名-", StringComparison.OrdinalIgnoreCase) ? "未命名" : stem;
    }

    private string GetTabHeader(string path)
    {
        if (_settings.IsDraftPath(path))
            return GetSuggestedSaveName(path);
        return Path.GetFileName(path);
    }

    private void RetargetSavedAsTab(string oldPath, string newPath)
    {
        _settings.RecordRecentFile(newPath);
        foreach (TabViewItem tab in EditorTabs.TabItems)
        {
            if (tab.Tag is string path && string.Equals(path, oldPath, StringComparison.OrdinalIgnoreCase))
            {
                tab.Tag = newPath;
                tab.Header = GetTabHeader(newPath);
                return;
            }
        }
    }

    private async Task<string?> PickMarkdownPathAsync()
    {
        try
        {
            var picker = new FileOpenPicker();
            var hWnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
            WinRT.Interop.InitializeWithWindow.Initialize(picker, hWnd);
            picker.SuggestedStartLocation = PickerLocationId.DocumentsLibrary;
            picker.FileTypeFilter.Add(".md");
            var file = await picker.PickSingleFileAsync();
            return file?.Path;
        }
        catch (Exception ex) { Log.Warning(ex, "Markdown file pick failed"); return null; }
    }

    private async Task<string?> PickSaveMarkdownPathAsync(string suggestedName)
    {
        try
        {
            var picker = new FileSavePicker();
            var hWnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
            WinRT.Interop.InitializeWithWindow.Initialize(picker, hWnd);
            picker.SuggestedStartLocation = PickerLocationId.DocumentsLibrary;
            picker.SuggestedFileName = string.IsNullOrWhiteSpace(suggestedName) ? "未命名" : suggestedName;
            picker.FileTypeChoices.Add("Markdown", [".md"]);
            var file = await picker.PickSaveFileAsync();
            return file?.Path;
        }
        catch (Exception ex) { Log.Warning(ex, "Markdown save pick failed"); return null; }
    }

    private async Task<DocumentSaveChoice> AskDocumentSaveChoiceAsync(
        string title, string message, string srcPath, bool allowDiscard)
    {
        var defaultName = GetSuggestedSaveName(srcPath);
        var activeNotebook = _settings.ActiveNotebook;
        var notebooks = _settings.Notebooks
            .OrderBy(n => n.Id == activeNotebook?.Id ? 0 : 1)
            .ToList();

        var actions = new List<(DocumentSaveAction Action, string Label)>();
        if (notebooks.Count > 0)
            actions.Add((DocumentSaveAction.Notebook, "保存到笔记本"));
        actions.Add((DocumentSaveAction.Disk, "保存到磁盘"));
        if (allowDiscard)
            actions.Add((DocumentSaveAction.Discard, "丢弃草稿"));

        // 保存方式横向平铺，一眼即可看全；笔记本和目录放到下方按需区域选择。
        var actionPicker = new RadioButtons
        {
            MaxColumns = 3,
            HorizontalAlignment = HorizontalAlignment.Left
        };
        foreach (var (_, label) in actions)
            actionPicker.Items.Add(label);
        actionPicker.SelectedIndex = 0;

        var fileNameBox = new TextBox
        {
            Text = defaultName,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            PlaceholderText = "文件名"
        };

        var notebookCombo = new ComboBox { HorizontalAlignment = HorizontalAlignment.Stretch };
        foreach (var nb in notebooks)
            notebookCombo.Items.Add(new ComboBoxItem { Content = nb.Name, Tag = nb.Id });
        if (notebookCombo.Items.Count > 0) notebookCombo.SelectedIndex = 0;

        var folderTree = new TreeView
        {
            SelectionMode = TreeViewSelectionMode.Single,
            CanDragItems = false,
            CanReorderItems = false,
            AllowDrop = false,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Top
        };
        if (Content is FrameworkElement root
            && root.Resources.TryGetValue("SaveFolderTreeTemplate", out var folderTemplate)
            && folderTemplate is DataTemplate dataTemplate)
            folderTree.ItemTemplate = dataTemplate;
        folderTree.Expanding += (_, args) => PopulateSaveFolderNode(args.Node);

        var savePathBlock = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            IsTextSelectionEnabled = true,
            FontSize = 12,
            Opacity = 0.72
        };

        var selectedFolders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        string? displayedNotebookId = null;

        Notebook? SelectedNotebook()
        {
            var id = (notebookCombo.SelectedItem as ComboBoxItem)?.Tag as string;
            return notebooks.FirstOrDefault(n => n.Id == id);
        }

        DocumentSaveAction SelectedAction()
        {
            var index = actionPicker.SelectedIndex;
            return index >= 0 && index < actions.Count ? actions[index].Action : DocumentSaveAction.Disk;
        }

        void UpdateNotebookSavePath()
        {
            var notebook = SelectedNotebook();
            var folder = SelectedSaveFolder(folderTree) ?? notebook?.Path;
            savePathBlock.Text = folder is null
                ? ""
                : DedupeFilePath(Path.Combine(folder, EnsureMarkdownFileName(fileNameBox.Text)));
        }

        void SelectFolderNode(TreeViewNode? node)
        {
            if (node is null || GetSaveFolderItem(node) is not { } folder) return;
            folderTree.SelectedNode = node;
            if (displayedNotebookId is not null)
                selectedFolders[displayedNotebookId] = folder.FullPath;
            UpdateNotebookSavePath();
        }

        // TreeView 的展开箭头会先消费普通点击事件；handledEventsToo=true 保证点箭头和点名称都选中同一目录。
        folderTree.AddHandler(UIElement.TappedEvent, new TappedEventHandler((_, args) =>
        {
            SelectFolderNode(SaveFolderNodeFromSource(folderTree, args.OriginalSource));
        }), handledEventsToo: true);
        folderTree.AddHandler(UIElement.DoubleTappedEvent, new DoubleTappedEventHandler((_, args) =>
        {
            // 双击名称只切换一次；双击三角完全交给 TreeView 的两次原生点击处理。
            if (!IsInsideNamedElement(args.OriginalSource, "SaveFolderNodeContent"))
                return;

            var node = SaveFolderNodeFromSource(folderTree, args.OriginalSource);
            if (node is null) return;
            SelectFolderNode(node);
            PopulateSaveFolderNode(node);
            node.IsExpanded = !node.IsExpanded;
            args.Handled = true;
        }), handledEventsToo: true);

        void RememberSelectedFolder()
        {
            if (displayedNotebookId is not null && SelectedSaveFolder(folderTree) is { } folder)
                selectedFolders[displayedNotebookId] = folder;
        }

        void ShowNotebookFolders(Notebook? notebook)
        {
            RememberSelectedFolder();
            displayedNotebookId = notebook?.Id;
            folderTree.RootNodes.Clear();
            if (notebook is null || !Directory.Exists(notebook.Path))
            {
                UpdateNotebookSavePath();
                return;
            }

            var root = CreateSaveFolderNode(notebook.Path, "根目录");
            PopulateSaveFolderNode(root);
            root.IsExpanded = true;
            folderTree.RootNodes.Add(root);

            var selected = selectedFolders.TryGetValue(notebook.Id, out var saved)
                ? saved
                : notebook.Path;
            SelectSaveFolder(folderTree, root, selected);
            UpdateNotebookSavePath();
        }

        void RefreshMainTreeIfCurrent(Notebook notebook)
        {
            if (PathsEqual(_fileService.CurrentFolder, notebook.Path)) RefreshTree();
        }

        async Task CreateFolderAsync(Notebook notebook, SaveFolderItem parent, string name)
        {
            try
            {
                var created = _fileService.CreateFolderAt(parent.FullPath, name);
                selectedFolders[notebook.Id] = created;
                ShowNotebookFolders(notebook);
                RefreshMainTreeIfCurrent(notebook);
            }
            catch (Exception ex) { Log.Warning(ex, "Create save-target folder failed: {Parent}", parent.FullPath); }
            await Task.CompletedTask;
        }

        async Task RenameFolderAsync(Notebook notebook, SaveFolderItem folder, string name)
        {
            var parent = Path.GetDirectoryName(folder.FullPath);
            if (parent is null) return;
            var newFull = Path.Combine(parent, name);
            if (PathsEqual(folder.FullPath, newFull)) return;
            if (!await FlushActiveEditorBeforePathChangeAsync(folder.FullPath, isDir: true)) return;

            try
            {
                var oldRel = Path.GetRelativePath(notebook.Path, folder.FullPath).Replace('\\', '/');
                var newRel = Path.GetRelativePath(notebook.Path, newFull).Replace('\\', '/');
                await _fileService.RenameEntryAsync(oldRel, newRel, notebook.Path);
                var activeMoved = await RetargetTabsUnderAsync(folder.FullPath, newFull, isDir: true);
                selectedFolders[notebook.Id] = newFull;
                ShowNotebookFolders(notebook);
                RefreshMainTreeIfCurrent(notebook);
                if (activeMoved is not null)
                {
                    SetActiveFile(activeMoved);
                    await ReloadOpenTabAsync(activeMoved);
                }
            }
            catch (Exception ex) { Log.Warning(ex, "Rename save-target folder failed: {Folder}", folder.FullPath); }
        }

        async Task DeleteFolderAsync(Notebook notebook, SaveFolderItem folder)
        {
            var parent = Path.GetDirectoryName(folder.FullPath) ?? notebook.Path;
            try
            {
                CloseTabsUnderAbsolute(folder.FullPath, isDirectory: true);
                _fileService.DeleteFolderAt(folder.FullPath, notebook.Path, _settings.FileDeleteMode == 1);
                selectedFolders[notebook.Id] = parent;
                ShowNotebookFolders(notebook);
                RefreshMainTreeIfCurrent(notebook);
            }
            catch (Exception ex) { Log.Warning(ex, "Delete save-target folder failed: {Folder}", folder.FullPath); }
            await Task.CompletedTask;
        }

        folderTree.RightTapped += (_, args) =>
        {
            if (FindAncestor<TreeViewItem>(args.OriginalSource as DependencyObject) is not { } container)
                return;
            var node = folderTree.NodeFromContainer(container);
            if (GetSaveFolderItem(node) is not { } folder || SelectedNotebook() is not { } notebook)
                return;

            SelectFolderNode(node);
            args.Handled = true;

            var menu = new MenuFlyout();
            AddMenuItem(menu, "新建文件夹", Mica.Controls.FileIcons.Create("newFolder"), () =>
                DispatcherQueue.TryEnqueue(() => ShowNameFlyout(
                    container, null, $"新建文件夹（{folder.Name}）", "新文件夹", isFile: false,
                    name => _ = CreateFolderAsync(notebook, folder, name))));

            if (node.Parent is not null)
            {
                AddMenuItem(menu, "重命名", GlyphRename, () =>
                    DispatcherQueue.TryEnqueue(() => ShowNameFlyout(
                        container, null, "重命名文件夹", folder.Name, isFile: false,
                        name => _ = RenameFolderAsync(notebook, folder, name))));
                AddMenuItem(menu, "删除", GlyphDelete, () =>
                    DispatcherQueue.TryEnqueue(() => ShowDeleteSaveFolderFlyout(
                        container, folder.Name, () => _ = DeleteFolderAsync(notebook, folder))));
            }
            menu.ShowAt(container, args.GetPosition(container));
        };

        var notebookPanel = new StackPanel { Spacing = 8 };
        notebookPanel.Children.Add(new TextBlock { Text = "笔记本" });
        notebookPanel.Children.Add(notebookCombo);

        var treeBorder = new Border
        {
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(4),
            Padding = new Thickness(4),
            Height = 250
        };
        if (Application.Current.Resources.TryGetValue("ControlStrokeColorDefaultBrush", out var stroke)
            && stroke is Microsoft.UI.Xaml.Media.Brush strokeBrush)
            treeBorder.BorderBrush = strokeBrush;
        var treeScroller = new ScrollViewer
        {
            Content = folderTree,
            VerticalScrollMode = ScrollMode.Enabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollMode = ScrollMode.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
        };
        treeBorder.Child = treeScroller;
        notebookPanel.Children.Add(treeBorder);

        var pathPanel = new StackPanel { Spacing = 4 };
        pathPanel.Children.Add(new TextBlock { Text = "当前保存路径" });
        pathPanel.Children.Add(savePathBlock);
        notebookPanel.Children.Add(pathPanel);

        var diskHint = new TextBlock
        {
            Text = "确认后将打开系统保存窗口。",
            Opacity = 0.7,
            Margin = new Thickness(0, 4, 0, 0)
        };
        var discardHint = new TextBlock
        {
            Text = "草稿文件和对应图片将被删除。",
            TextWrapping = TextWrapping.Wrap,
            Opacity = 0.7,
            Margin = new Thickness(0, 4, 0, 0)
        };

        var namePanel = new StackPanel { Spacing = 4 };
        namePanel.Children.Add(new TextBlock { Text = "文件名" });
        namePanel.Children.Add(fileNameBox);

        var confirmButton = new Button
        {
            Content = "保存",
            Width = 96,
            Style = Application.Current.Resources["AccentButtonStyle"] as Style
        };
        var cancelButton = new Button { Content = "取消", Width = 96 };
        var buttonRow = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            HorizontalAlignment = HorizontalAlignment.Right,
            Spacing = 8,
            Margin = new Thickness(0, 16, 0, 0)
        };
        buttonRow.Children.Add(confirmButton);
        buttonRow.Children.Add(cancelButton);

        var panel = new StackPanel { Width = 560, Padding = new Thickness(24) };
        var titleBlock = new TextBlock
        {
            Text = title,
            FontSize = 20,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
            TextWrapping = TextWrapping.Wrap
        };
        panel.Children.Add(titleBlock);
        var messageBlock = new TextBlock
        {
            Text = message,
            TextWrapping = TextWrapping.Wrap,
            Opacity = 0.75,
            Margin = new Thickness(0, 8, 0, 0)
        };
        actionPicker.Margin = new Thickness(0, 14, 0, 0);
        namePanel.Margin = new Thickness(0, 14, 0, 0);
        notebookPanel.Margin = new Thickness(0, 10, 0, 0);
        panel.Children.Add(messageBlock);
        panel.Children.Add(actionPicker);
        panel.Children.Add(namePanel);
        panel.Children.Add(notebookPanel);
        panel.Children.Add(diskHint);
        panel.Children.Add(discardHint);
        panel.Children.Add(buttonRow);

        var result = new DocumentSaveChoice(DocumentSaveAction.Cancel, null, null, defaultName);
        var dialog = new ContentDialog
        {
            Content = panel,
            XamlRoot = Content.XamlRoot,
        };
        dialog.Resources["ContentDialogPadding"] = new Thickness(0);
        dialog.Resources["ContentDialogMaxWidth"] = 620.0;

        void SyncFields()
        {
            var action = SelectedAction();
            var isNotebook = action == DocumentSaveAction.Notebook;
            notebookPanel.Visibility = isNotebook ? Visibility.Visible : Visibility.Collapsed;
            diskHint.Visibility = action == DocumentSaveAction.Disk ? Visibility.Visible : Visibility.Collapsed;
            discardHint.Visibility = action == DocumentSaveAction.Discard ? Visibility.Visible : Visibility.Collapsed;
            namePanel.Visibility = action == DocumentSaveAction.Discard ? Visibility.Collapsed : Visibility.Visible;
            confirmButton.Content = action switch
            {
                DocumentSaveAction.Disk => "选择位置",
                DocumentSaveAction.Discard => "丢弃",
                _ => "保存"
            };

            if (isNotebook)
                ShowNotebookFolders(SelectedNotebook());
        }

        actionPicker.SelectionChanged += (_, _) => SyncFields();
        fileNameBox.TextChanged += (_, _) => UpdateNotebookSavePath();
        notebookCombo.SelectionChanged += (_, _) =>
        {
            if (SelectedAction() == DocumentSaveAction.Notebook)
                ShowNotebookFolders(SelectedNotebook());
        };
        dialog.Opened += (_, _) =>
        {
            if (FindByName(dialog, "CommandSpace") is { } commandSpace)
                commandSpace.Visibility = Visibility.Collapsed;
        };
        SyncFields();

        confirmButton.Click += (_, _) =>
        {
            var action = SelectedAction();
            var notebook = SelectedNotebook();
            var notebookId = notebook?.Id;
            if (action == DocumentSaveAction.Notebook && string.IsNullOrWhiteSpace(notebookId))
                return;
            var folderPath = action == DocumentSaveAction.Notebook
                ? SelectedSaveFolder(folderTree) ?? notebook?.Path
                : null;
            result = new DocumentSaveChoice(action, notebookId, folderPath, fileNameBox.Text);
            dialog.Hide();
        };
        cancelButton.Click += (_, _) =>
        {
            result = new DocumentSaveChoice(DocumentSaveAction.Cancel, null, null, defaultName);
            dialog.Hide();
        };
        dialog.Closing += (_, _) =>
        {
            if (result.Action != DocumentSaveAction.Cancel) return;
            result = new DocumentSaveChoice(DocumentSaveAction.Cancel, null, null, defaultName);
        };

        await dialog.ShowAsync();
        return result;
    }

    private static TreeViewNode CreateSaveFolderNode(string path, string name)
    {
        var fullPath = Path.GetFullPath(path);
        return new TreeViewNode
        {
            Content = new SaveFolderItem(name, fullPath),
            HasUnrealizedChildren = EnumerateSaveFolders(fullPath).Count > 0
        };
    }

    private static void PopulateSaveFolderNode(TreeViewNode node)
    {
        if (GetSaveFolderItem(node) is not { } folder || !node.HasUnrealizedChildren) return;

        node.Children.Clear();
        foreach (var childPath in EnumerateSaveFolders(folder.FullPath))
            node.Children.Add(CreateSaveFolderNode(childPath, Path.GetFileName(childPath)));
        node.HasUnrealizedChildren = false;
    }

    private static IReadOnlyList<string> EnumerateSaveFolders(string path)
    {
        try
        {
            return Directory.EnumerateDirectories(path)
                .Where(p =>
                {
                    var name = Path.GetFileName(p);
                    return !name.StartsWith('.') && !name.StartsWith("~$", StringComparison.OrdinalIgnoreCase);
                })
                .OrderBy(p => Path.GetFileName(p), StringComparer.CurrentCultureIgnoreCase)
                .ToList();
        }
        catch
        {
            return [];
        }
    }

    private static void SelectSaveFolder(TreeView tree, TreeViewNode root, string targetPath)
    {
        tree.SelectedNode = root;
        if (GetSaveFolderItem(root) is not { } rootFolder) return;
        var rootPath = rootFolder.FullPath;
        string target;
        try { target = Path.GetFullPath(targetPath); }
        catch { return; }
        if (!IsPathUnder(rootPath, target)) return;

        var relative = Path.GetRelativePath(rootPath, target);
        if (relative == ".") return;

        var current = root;
        foreach (var part in relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
        {
            PopulateSaveFolderNode(current);
            var child = current.Children.FirstOrDefault(n =>
                GetSaveFolderItem(n) is { } item
                && string.Equals(item.Name, part, StringComparison.OrdinalIgnoreCase));
            if (child is null) return;
            current.IsExpanded = true;
            current = child;
        }
        tree.SelectedNode = current;
    }

    private static string? SelectedSaveFolder(TreeView tree) =>
        GetSaveFolderItem(tree.SelectedNode)?.FullPath;

    private static SaveFolderItem? GetSaveFolderItem(TreeViewNode? node) =>
        node?.Content switch
        {
            SaveFolderItem item => item,
            FrameworkElement { Tag: SaveFolderItem item } => item,
            _ => null
        };

    private static TreeViewNode? SaveFolderNodeFromSource(TreeView tree, object? source)
    {
        if (source is not DependencyObject element
            || FindAncestor<TreeViewItem>(element) is not { } container)
            return null;
        return tree.NodeFromContainer(container);
    }

    private static bool IsInsideNamedElement(object? source, string name)
    {
        var element = source as DependencyObject;
        while (element is not null)
        {
            if (element is FrameworkElement frameworkElement && frameworkElement.Name == name)
                return true;
            if (element is TreeViewItem)
                return false;
            element = Microsoft.UI.Xaml.Media.VisualTreeHelper.GetParent(element);
        }
        return false;
    }

    private static T? FindAncestor<T>(DependencyObject? element) where T : DependencyObject
    {
        while (element is not null)
        {
            if (element is T match) return match;
            element = Microsoft.UI.Xaml.Media.VisualTreeHelper.GetParent(element);
        }
        return null;
    }

    // 保存对话框本身已占用 ContentDialog，目录删除确认用轻量 Flyout，避免嵌套第二个对话框。
    private void ShowDeleteSaveFolderFlyout(FrameworkElement anchor, string folderName, Action onConfirm)
    {
        var title = new TextBlock
        {
            Text = "删除文件夹",
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold
        };
        var message = new TextBlock
        {
            Text = $"将“{folderName}”及其中内容{(_settings.FileDeleteMode == 1 ? "永久删除" : "移入回收站")}。",
            TextWrapping = TextWrapping.Wrap,
            MaxWidth = 300,
            Margin = new Thickness(0, 8, 0, 0)
        };
        var deleteButton = new Button
        {
            Content = "删除",
            Width = 88,
            Style = Application.Current.Resources["AccentButtonStyle"] as Style
        };
        deleteButton.Resources["AccentButtonBackground"] = HexBrush("C42B1C");
        deleteButton.Resources["AccentButtonBackgroundPointerOver"] = HexBrush("B0261A");
        deleteButton.Resources["AccentButtonBackgroundPressed"] = HexBrush("9C2117");
        deleteButton.Resources["AccentButtonForeground"] = HexBrush("FFFFFF");
        deleteButton.Resources["AccentButtonForegroundPointerOver"] = HexBrush("FFFFFF");
        deleteButton.Resources["AccentButtonForegroundPressed"] = HexBrush("FFFFFF");
        var cancelButton = new Button { Content = "取消", Width = 88 };
        var buttons = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            HorizontalAlignment = HorizontalAlignment.Right,
            Spacing = 8,
            Margin = new Thickness(0, 14, 0, 0)
        };
        buttons.Children.Add(deleteButton);
        buttons.Children.Add(cancelButton);

        var content = new StackPanel { MinWidth = 300 };
        content.Children.Add(title);
        content.Children.Add(message);
        content.Children.Add(buttons);
        var flyout = new Flyout { Content = content, Placement = Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode.Bottom };
        deleteButton.Click += (_, _) =>
        {
            flyout.Hide();
            onConfirm();
        };
        cancelButton.Click += (_, _) => flyout.Hide();
        flyout.ShowAt(anchor);
    }

    private static string EnsureMarkdownFileName(string name)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var clean = new string((name ?? "").Select(c => invalid.Contains(c) ? '_' : c).ToArray()).Trim();
        if (string.IsNullOrWhiteSpace(clean)) clean = "未命名";
        return clean.EndsWith(".md", StringComparison.OrdinalIgnoreCase) ? clean : $"{clean}.md";
    }

    private static string DedupeFilePath(string path)
    {
        if (!File.Exists(path)) return path;
        var dir = Path.GetDirectoryName(path)!;
        var stem = Path.GetFileNameWithoutExtension(path);
        var ext = Path.GetExtension(path);
        for (var i = 1; ; i++)
        {
            var candidate = Path.Combine(dir, $"{stem} ({i}){ext}");
            if (!File.Exists(candidate)) return candidate;
        }
    }

    private async Task<bool> CloseTabAsync(TabViewItem tab)
    {
        if (_documentOperation || _closingDocuments || _conflictDialogOpen || _pendingDocumentLoads > 0) return false;
        _documentOperation = true;
        var enabled = EditorHost.IsEnabled;
        EditorHost.IsEnabled = false;
        try { return await CloseTabCoreAsync(tab); }
        catch (Exception ex)
        {
            Log.Warning(ex, "关闭文档失败");
            await ShowMessageAsync("无法关闭文档", ex.Message);
            return false;
        }
        finally { EditorHost.IsEnabled = enabled; _documentOperation = false; _ = DrainShellRequestsAsync(); }
    }

    private async Task<bool> CloseTabCoreAsync(TabViewItem tab)
    {
        if (ReferenceEquals(EditorTabs.SelectedItem, tab) && !await CaptureActiveDocumentAsync(save: true))
        {
            await ShowMessageAsync("暂时无法关闭", "请等待文档加载或输入法输入结束，再关闭标签。");
            return false;
        }
        // 有恢复内容时明确选择保留或丢弃，不再悄悄关闭后在重启时复活。
        if (tab.Tag is string conflictPath && await DocumentSessions.HasPendingRecoveryAsync(conflictPath))
        {
            var dialog = new ContentDialog
            {
                XamlRoot = Content.XamlRoot, Title = "关闭待处理文档",
                Content = "此文档有未写回磁盘的内容。保留后下次启动会恢复；丢弃只放弃当前恢复内容（草稿同时删除），不覆盖外部文件。",
                PrimaryButtonText = "保留并关闭", SecondaryButtonText = "丢弃并关闭", CloseButtonText = "取消"
            };
            var result = await dialog.ShowAsync();
            if (result == ContentDialogResult.None) return false;
            if (result == ContentDialogResult.Secondary)
            {
                if (_settings.IsDraftPath(conflictPath)) await DeleteDraftFileAsync(conflictPath);
                else await DocumentSessions.ForgetAsync(conflictPath, discardRecovery: true);
            }
            else await DocumentSessions.ForgetAsync(conflictPath);
            RemoveTabFromEditor(tab);
            return true;
        }
        if (tab.Tag is string path && _settings.IsDraftPath(path))
        {
            if (ReferenceEquals(EditorTabs.SelectedItem, tab))
            {
                if (!await SaveCurrentEditorAsync()) return false;
            }

            if (_settings.DraftCloseBehavior == 1)
            {
                // Keep it in the draft folder.
            }
            else if (_settings.DraftCloseBehavior == 2)
            {
                await DeleteDraftFileAsync(path);
            }
            else
            {
                var choice = await AskDocumentSaveChoiceAsync(
                    "关闭草稿",
                    $"“{Path.GetFileName(path)}” 还在草稿区。选择保存位置，或者丢弃它。",
                    path,
                    allowDiscard: true);
                if (choice.Action == DocumentSaveAction.Cancel) return false;
                if (!await SaveDocumentWithChoiceAsync(
                        path, choice, GetSuggestedSaveName(path), retargetOpenTab: true))
                    return false;
            }
        }

        if (tab.Tag is string closedPath) await DocumentSessions.ForgetAsync(closedPath);
        RemoveTabFromEditor(tab);
        return true;
    }

    private void RemoveTabFromEditor(TabViewItem tab)
    {
        EditorTabs.TabItems.Remove(tab);
        if (tab.Tag is string path)
        {
            _documentConflicts.RemoveAll(c => SameDocument(c.Path, path));
            _dismissedConflicts.Remove(path);
        }
        UpdateConflictChrome();
        UpdateEditorChrome();

        if (EditorTabs.TabItems.Count == 0)
        {
            _ipcRouter.SendNotification("editor.load", new { relPath = "", body = "" });
            ClearActiveFile();
        }
        PersistOpenTabs();
    }

    private async Task DeleteDraftFileAsync(string path)
    {
        await DocumentSessions.CompleteInternalRemovalAsync(path, () =>
        {
            FileService.DeletePath(path, isDir: false, permanent: _settings.FileDeleteMode == 1);
            if (File.Exists(path)) throw new IOException("草稿未删除，已保留标签，请重试。");
            // 正文删除成功后才清理资产；资产失败不再让已丢弃的正文复活。
            try { _fileService.DeleteNoteAssets(path, _settings.DraftFolderPath, false, _settings.FileDeleteMode == 1); }
            catch (Exception ex) { Log.Warning(ex, "清理已丢弃草稿的资产失败: {Path}", path); }
            return Task.CompletedTask;
        });
        _documentConflicts.RemoveAll(c => SameDocument(c.Path, path));
        _dismissedConflicts.Remove(path);
        UpdateConflictChrome();
    }
    private async void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (_allowWindowClose) return;

        args.Cancel = true;
        if (_documentOperation || _conflictDialogOpen || _conflictWindow is not null) return;
        await RequestWindowCloseAsync();
    }

    // 主动 Window.Close 不经过 AppWindow.Closing；所有需要保存的退出显式走这里。
    private async Task RequestWindowCloseAsync()
    {
        if (_closingDocuments) return;
        if (_pendingDocumentLoads > 0 || _conflictDialogOpen || _conflictWindow is not null) return;
        _closingDocuments = true;
        Program.Closing = true;
        // 更新校验安装包期间也不能继续输入，否则会产生快照之后的新编辑。
        var editorWasEnabled = EditorHost.IsEnabled;
        EditorHost.IsEnabled = false;
        try
        {
            if (!await CaptureActiveDocumentAsync(save: true))
            {
                await ShowMessageAsync("暂时无法关闭", "未能保留编辑器当前内容，请等待文档加载或输入法输入结束后重试。");
                return;
            }
            var draftTabs = EditorTabs.TabItems
                .OfType<TabViewItem>()
                .Where(t => t.Tag is string path && _settings.IsDraftPath(path) && !DocumentSessions.HasRecovery(path))
                .ToList();

            foreach (var tab in draftTabs)
            {
                if (tab.Tag is not string path) continue;
                if (_settings.DraftCloseBehavior == 2)
                {
                    await DeleteDraftFileAsync(path);
                    RemoveTabFromEditor(tab);
                }
                else if (_settings.DraftCloseBehavior == 1)
                {
                    continue;
                }
                else
                {
                    var choice = await AskDocumentSaveChoiceAsync(
                        "关闭草稿",
                        $"“{Path.GetFileName(path)}” 还在草稿区。选择保存位置，或者丢弃它。",
                        path,
                        allowDiscard: true);
                    if (choice.Action == DocumentSaveAction.Cancel) return;
                    if (!await SaveDocumentWithChoiceAsync(
                            path, choice, GetSuggestedSaveName(path), retargetOpenTab: true))
                        return;
                    if (choice.Action == DocumentSaveAction.Discard)
                        RemoveTabFromEditor(tab);
                }
            }

            PersistOpenTabs();
            var recoveryPaths = await DocumentSessions.PendingRecoveryPathsAsync();
            if (recoveryPaths.Length > 0)
            {
                var recoveryDialog = new ContentDialog
                {
                    XamlRoot = Content.XamlRoot,
                    Title = _updateAfterClose ? "保留待处理内容并更新？" : "保留待处理内容并退出？",
                    Content = new ScrollViewer
                    {
                        MaxHeight = 320,
                        Content = new TextBlock
                        {
                            Text = $"有 {recoveryPaths.Length} 份内容已保存为恢复副本。选择保留则下次启动恢复；也可以先打开处理。\n\n" + string.Join("\n", recoveryPaths),
                            TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.None
                        }
                    },
                    PrimaryButtonText = _updateAfterClose ? "保留并更新" : "保留并退出",
                    SecondaryButtonText = "打开处理", CloseButtonText = "取消"
                };
                var result = await recoveryDialog.ShowAsync();
                if (result == ContentDialogResult.Secondary)
                {
                    NavigateTo(new ViewState(ViewKind.Files, null));
                    foreach (var path in recoveryPaths) await OpenNoteAsync(path);
                }
                if (result != ContentDialogResult.Primary) return;
            }
            if (_updateAfterClose)
            {
                try { await _updates.StartInstallerAfterExitAsync(); }
                catch (Exception ex)
                {
                    await ShowMessageAsync("无法启动更新", ex.Message);
                    return;
                }
            }
            Program.Exiting = true;
            _allowWindowClose = true;
            Close();
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "保存关闭流程失败，保持窗口打开");
            await ShowMessageAsync("暂时无法关闭", ex.Message);
        }
        finally
        {
            _closingDocuments = false;
            Program.Closing = false;
            _updateAfterClose = false;
            if (!_allowWindowClose)
            {
                EditorHost.IsEnabled = editorWasEnabled;
                // 退出中移除/另存了草稿后若取消，重新加载真正选中的标签。
                await LoadSelectedDocumentAsync();
                _ = DrainShellRequestsAsync();
            }
        }
    }

}
