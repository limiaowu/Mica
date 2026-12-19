using System.Collections.ObjectModel;
using System.Text.Json;
using System.Text.Json.Serialization;
using Mica.Models;
using Serilog;

namespace Mica.Services;

// Single source of truth for global app state, persisted to one settings.json
// (theme preference + the notebook registry + which notebook is active). Replaces
// the old loose theme.txt / last-folder.txt, which are migrated in on first run.
// Pure file system, no database — consistent with the project's design.
public sealed partial class SettingsService
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private static string MicaDir => System.IO.Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Mica");

    private static string SettingsPath => System.IO.Path.Combine(MicaDir, "settings.json");
    private static string LegacyThemePath => System.IO.Path.Combine(MicaDir, "theme.txt");
    private static string LegacyFolderPath => System.IO.Path.Combine(MicaDir, "last-folder.txt");
    private static string DefaultDraftFolderPath => System.IO.Path.Combine(MicaDir, "Drafts");

    private AppState _state = new();

    public bool CheckForUpdates
    {
        get => _state.CheckForUpdates;
        set { _state.CheckForUpdates = value; Save(); }
    }

    public bool DownloadUpdatesAutomatically
    {
        get => _state.DownloadUpdatesAutomatically;
        set { _state.DownloadUpdatesAutomatically = value; Save(); }
    }

    // 笔记本注册表。主页拖动顺序单独保存在各排序方式的投影设置中。
    public ObservableCollection<Notebook> Notebooks { get; } = [];

    public string ThemePref
    {
        get => _state.Theme;
        set { _state.Theme = value; Save(); }
    }

    public string? ActiveNotebookId
    {
        get => _state.ActiveNotebookId;
        set { _state.ActiveNotebookId = value; Save(); }
    }

    // Default for the "新建笔记本" dialog: true → create a same-named subfolder under
    // the chosen directory; false → use the chosen directory as-is. Read is free
    // (in-memory); only written to disk on Save(), so toggling in the dialog doesn't
    // thrash settings.json.
    public bool CreateInNewSubfolder
    {
        get => _state.CreateInNewSubfolder;
        set { _state.CreateInNewSubfolder = value; Save(); }
    }

    // Default parent directory pre-filled in the 新建笔记本 dialog (so the user doesn't
    // have to browse every time). Null = no default.
    public string? DefaultParentDir
    {
        get => _state.DefaultParentDir;
        set { _state.DefaultParentDir = value; Save(); }
    }

    // Backing folder for unsaved "new file" drafts. It is not a notebook and is hidden
    // from the notebook registry, but files are real .md files so crash recovery works.
    public string DraftFolderPath
    {
        get => string.IsNullOrWhiteSpace(_state.DraftFolderPath)
            ? DefaultDraftFolderPath
            : _state.DraftFolderPath!;
        set
        {
            _state.DraftFolderPath = string.IsNullOrWhiteSpace(value)
                ? null
                : Path.GetFullPath(value.Trim());
            Save();
        }
    }

    // 0 = ask, 1 = keep draft on disk, 2 = discard draft file/assets.
    public int DraftCloseBehavior
    {
        get => _state.DraftCloseBehavior;
        set { _state.DraftCloseBehavior = value is >= 0 and <= 2 ? value : 0; Save(); }
    }

    // 0 每次询问；1 从磁盘覆盖；2 保留当前内容。新字段避免旧序号改变含义。
    public int ExternalChangeBehavior
    {
        get => _state.ExternalChangePolicy ?? (_state.ExternalChangeBehavior == 2 ? 1 : 0);
        set { _state.ExternalChangePolicy = value is >= 0 and <= 2 ? value : 0; Save(); }
    }

    // --- Editor appearance (pushed to the web editor over IPC: editor.config) ---

    // A CSS font-family string applied to the WYSIWYG canvas.
    public string EditorFontFamily
    {
        get => _state.EditorFontFamily;
        set { _state.EditorFontFamily = value; Save(); }
    }

    // Editor body font size in px.
    public int EditorFontSize
    {
        get => _state.EditorFontSize;
        set { _state.EditorFontSize = value; Save(); }
    }

    // Writing-canvas max width in px (narrow / medium / wide).
    public int EditorLineWidth
    {
        get => _state.EditorLineWidth;
        set { _state.EditorLineWidth = value; Save(); }
    }

    // Debounce before an edit is flushed to disk (ms).
    public int AutoSaveDebounceMs
    {
        get => _state.AutoSaveDebounceMs;
        set { _state.AutoSaveDebounceMs = value; Save(); }
    }

    // 代码块是否显示行号（默认显示）。
    public bool EditorShowLineNumbers
    {
        get => _state.EditorShowLineNumbers;
        set { _state.EditorShowLineNumbers = value; Save(); }
    }

    // 段落首行缩进 2 字符（默认关）。
    public bool EditorFirstLineIndent
    {
        get => _state.EditorFirstLineIndent;
        set { _state.EditorFirstLineIndent = value; Save(); }
    }

    // 删除图片是否二次确认（图前按 Del / 图后按退格 / 选中图后按删除键，先标红框、再按才删；默认开 = 二次确认）。
    public bool EditorImageDeleteConfirm
    {
        get => _state.EditorImageDeleteConfirm;
        set { _state.EditorImageDeleteConfirm = value; Save(); }
    }

    public bool EditorGalleryDeleteConfirm
    {
        get => _state.EditorGalleryDeleteConfirm;
        set { _state.EditorGalleryDeleteConfirm = value; Save(); }
    }

    public bool EditorCodeBlockDeleteConfirm
    {
        get => _state.EditorCodeBlockDeleteConfirm;
        set { _state.EditorCodeBlockDeleteConfirm = value; Save(); }
    }

    public bool EditorMathBlockDeleteConfirm
    {
        get => _state.EditorMathBlockDeleteConfirm;
        set { _state.EditorMathBlockDeleteConfirm = value; Save(); }
    }

    public bool EditorTableDeleteConfirm
    {
        get => _state.EditorTableDeleteConfirm;
        set { _state.EditorTableDeleteConfirm = value; Save(); }
    }

    public bool EditorHtmlBlockDeleteConfirm
    {
        get => _state.EditorHtmlBlockDeleteConfirm;
        set { _state.EditorHtmlBlockDeleteConfirm = value; Save(); }
    }

    public bool EditorDetailsBlockDeleteConfirm
    {
        get => _state.EditorDetailsBlockDeleteConfirm;
        set { _state.EditorDetailsBlockDeleteConfirm = value; Save(); }
    }

    public bool EditorHorizontalRuleDeleteConfirm
    {
        get => _state.EditorHorizontalRuleDeleteConfirm;
        set { _state.EditorHorizontalRuleDeleteConfirm = value; Save(); }
    }

    // 粘贴/拖入图片时的存储模式（对标 Typora 图片设置下拉）：
    //   0 = 不复制（用原绝对路径） / 1 = 内嵌 base64 / 2 = 当前目录（与 .md 同级）
    //   3 = assets/ 子文件夹（与 .md 同级） / 4 = .mica 统一管理（默认，落 .mica/assets/<笔记>/）
    public int ImageStorageMode
    {
        get => _state.ImageStorageMode;
        set { _state.ImageStorageMode = value; Save(); }
    }

    // 编辑器缩放比例（整体功能，全应用一个值）。1.0 = 100%。
    public double EditorZoom
    {
        get => _state.EditorZoom;
        set { _state.EditorZoom = value; Save(); }
    }

    // 是否允许 Ctrl+滚轮缩放。
    public bool EditorZoomWheelEnabled
    {
        get => _state.EditorZoomWheelEnabled;
        set { _state.EditorZoomWheelEnabled = value; Save(); }
    }

    // How the × close button behaves on editor tabs, following WinUI's TabView design:
    //   0 = 悬停时显示（OnPointerOver：当前标签常显，其余标签悬停时才显）— 默认
    //   1 = 始终显示（Always）
    //   2 = 始终隐藏（所有标签 IsClosable=false；仍可用 Ctrl+W 关闭）
    public int TabCloseButtonMode
    {
        get => _state.TabCloseButtonMode;
        set { _state.TabCloseButtonMode = value; Save(); }
    }

    // Width (px) of the sidebar column; the drag grip on its right edge persists this.
    public double SidebarWidth
    {
        get => _state.SidebarWidth;
        set { _state.SidebarWidth = value; Save(); }
    }

    // When the workspace file tree is collapsed, show the active notebook name centered
    // in the title bar (so the user still knows which notebook is open). Only takes
    // effect while the editor view is showing AND the sidebar is collapsed.
    public bool ShowTitleBarNotebookName
    {
        get => _state.ShowTitleBarNotebookName;
        set { _state.ShowTitleBarNotebookName = value; Save(); }
    }

    // How笔记/文件夹 deletes behave: 0 = 移入回收站（默认，安全）; 1 = 永久删除.
    public int FileDeleteMode
    {
        get => _state.FileDeleteMode;
        set { _state.FileDeleteMode = value; Save(); }
    }

    // How笔记本 deletes behave: 0 = 仅移除（默认，保留磁盘文件）; 1 = 移入回收站; 2 = 永久删除.
    public int NotebookDeleteMode
    {
        get => _state.NotebookDeleteMode;
        set { _state.NotebookDeleteMode = value; Save(); }
    }

    // After creating a new note, open it in a tab right away.
    public bool OpenNoteAfterCreate
    {
        get => _state.OpenNoteAfterCreate;
        set { _state.OpenNoteAfterCreate = value; Save(); }
    }

    // How a file is opened from the workspace tree: 0 = 单击（默认）; 1 = 双击.
    public int OpenFileTrigger
    {
        get => _state.OpenFileTrigger;
        set { _state.OpenFileTrigger = value; Save(); }
    }

    // 打开文件夹后的处理：0 = 作为普通文件夹; 1 = 添加为笔记本; 2 = 每次询问（默认）.
    public int OpenFolderBehavior
    {
        get => _state.OpenFolderBehavior;
        set { _state.OpenFolderBehavior = value is >= 0 and <= 2 ? value : 0; Save(); }
    }

    // After creating a new notebook: 0 = 进入详情页（默认）; 1 = 直接作为工作区进入.
    public int NewNotebookEntry
    {
        get => _state.NewNotebookEntry;
        set { _state.NewNotebookEntry = value; Save(); }
    }

    public event Action? OutlineLevelsChanged;
    public bool OutlineShowLevels
    {
        get => _state.OutlineShowLevels;
        set
        {
            if (_state.OutlineShowLevels == value) return;
            _state.OutlineShowLevels = value;
            Save();
            OutlineLevelsChanged?.Invoke();
        }
    }

    public bool OutlineHierarchy
    {
        get => _state.OutlineHierarchy;
        set { _state.OutlineHierarchy = value; Save(); }
    }

    // --- Startup behavior ---

    // 工作区是目录树根，与活动标签及上次活动笔记本独立。
    // null 为尚未记录的新字段（兼容旧版笔记本恢复）；空字符串表示明确没有工作区。
    public string? LastWorkspacePath
    {
        get => _state.LastWorkspacePath ?? ActiveNotebook?.Path;
        set
        {
            var path = value ?? "";
            if (string.Equals(_state.LastWorkspacePath, path, StringComparison.OrdinalIgnoreCase)) return;
            _state.LastWorkspacePath = path;
            Save();
        }
    }


    // 恢复工作区与标签页会话；保留旧设置名以兼容已保存的用户偏好。
    public bool RestoreLastNotebook
    {
        get => _state.RestoreLastNotebook;
        set { _state.RestoreLastNotebook = value; Save(); }
    }

    // User-defined order of the reorderable top-rail buttons, by Tag ("Files"/"Outline").
    // 笔记本 is in the footer (fixed) and 编辑器 was removed, so neither is here. Search box
    // + hamburger toggle are fixed too. Reordered from the settings page.
    public List<string> NavOrder
    {
        get => _state.NavOrder;
        set { _state.NavOrder = value; Save(); }
    }

    public Notebook? ActiveNotebook =>
        Notebooks.FirstOrDefault(n => n.Id == _state.ActiveNotebookId);

    // 找包含某笔记的笔记本根目录（最长前缀匹配），用于把图片落到该笔记本的 .mica 下。
    // 粘贴落盘（ImageSaveHandler）与替换图片（MainWindow.ReplaceImageAsync）共用，避免重复。
    public string? ResolveNotebookRoot(string noteAbsPath)
    {
        string note;
        try { note = Path.GetFullPath(noteAbsPath); } catch { return null; }
        string? best = null;
        foreach (var nb in Notebooks)
        {
            string root;
            try { root = Path.GetFullPath(nb.Path).TrimEnd('\\', '/'); }
            catch { continue; }
            if (note.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                && (best is null || root.Length > best.Length))
                best = root;
        }
        return best;
    }

    public string EnsureDraftFolder()
    {
        var path = DraftFolderPath;
        Directory.CreateDirectory(path);
        return path;
    }

    public bool IsDraftPath(string noteAbsPath)
    {
        try { return IsPathUnder(noteAbsPath, DraftFolderPath); }
        catch { return false; }
    }

    // Storage root for .mica assets. Notebooks use their registered root, drafts use the
    // draft folder, and loose external files fall back to their own directory.
    public string? ResolveStorageRoot(string noteAbsPath)
    {
        if (ResolveNotebookRoot(noteAbsPath) is { } notebookRoot) return notebookRoot;
        return IsDraftPath(noteAbsPath) ? DraftFolderPath : null;
    }

    public int ResolveImageStorageMode(string noteAbsPath)
    {
        if (ResolveNotebookRoot(noteAbsPath) is not null || IsDraftPath(noteAbsPath))
            return ImageStorageMode;

        string note;
        try { note = Path.GetFullPath(noteAbsPath); } catch { return 3; }
        var noteDir = Path.GetDirectoryName(note);
        if (noteDir is null) return 3;

        var dedicated = Path.Combine(noteDir, Path.GetFileNameWithoutExtension(note) + ".assets");
        if (Directory.Exists(dedicated)) return 5;
        return 3; // External loose .md files default to a plain assets/ folder, not .mica/.
    }

    private static bool IsPathUnder(string path, string root)
    {
        var full = Path.GetFullPath(path).TrimEnd('\\', '/');
        var normalizedRoot = Path.GetFullPath(root).TrimEnd('\\', '/');
        return full.Equals(normalizedRoot, StringComparison.OrdinalIgnoreCase)
            || full.StartsWith(normalizedRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            || full.StartsWith(normalizedRoot + Path.AltDirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    public void Load()
    {
        try
        {
            if (File.Exists(SettingsPath))
            {
                var json = File.ReadAllText(SettingsPath);
                _state = JsonSerializer.Deserialize<AppState>(json, JsonOpts) ?? new AppState();
            }
            else
            {
                MigrateLegacy();
            }
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Failed to load settings.json; starting fresh");
            _state = new AppState();
        }

        InitializeNavigationEntries();
        Notebooks.Clear();
        foreach (var nb in _state.Notebooks)
            Notebooks.Add(nb);
        if (_state.EditorMenuTransparency is int previousTransparency)
        {
            // 旧版 100% 表示完全露出系统底材，迁移为原生亚克力。
            _state.EditorUseAcrylicMenus |= previousTransparency == 100;
            _state.EditorMenuTransparency = null;
            Save();
        }
    }

    // First run after upgrading: fold theme.txt + last-folder.txt into the new model.
    private void MigrateLegacy()
    {
        try
        {
            if (File.Exists(LegacyThemePath))
            {
                var pref = File.ReadAllText(LegacyThemePath).Trim();
                if (pref is "System" or "Light" or "Dark") _state.Theme = pref;
            }

            if (File.Exists(LegacyFolderPath))
            {
                var path = File.ReadAllText(LegacyFolderPath).Trim();
                if (Directory.Exists(path))
                {
                    var nb = NewNotebook(path);
                    _state.Notebooks.Add(nb);
                    _state.ActiveNotebookId = nb.Id;
                }
            }

            Save();
            Log.Information("Migrated legacy theme.txt / last-folder.txt into settings.json");
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Legacy settings migration failed");
        }
    }

    public void Save() => TrySave();

    // 封面替换需要确认设置已落盘，成功前不能删除旧副本。
    public bool TrySave()
    {
        var temporary = SettingsPath + ".tmp";
        try
        {
            Directory.CreateDirectory(MicaDir);
            _state.Notebooks = Notebooks.ToList();
            File.WriteAllText(temporary, JsonSerializer.Serialize(_state, JsonOpts));
            File.Move(temporary, SettingsPath, overwrite: true);
            return true;
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Failed to save settings.json");
            return false;
        }
        finally { try { File.Delete(temporary); } catch { } }
    }

    // Find a registered notebook for the given folder path (normalized compare), or null.
    // 供「新建/打开文件夹」在动手前判断该位置是否已是笔记本，好提示用户而不是默默重用。
    public Notebook? FindNotebookByPath(string folderPath)
    {
        var normalized = System.IO.Path.GetFullPath(folderPath).TrimEnd('\\', '/');
        return Notebooks.FirstOrDefault(n =>
            string.Equals(System.IO.Path.GetFullPath(n.Path).TrimEnd('\\', '/'), normalized,
                StringComparison.OrdinalIgnoreCase));
    }

    // Add a folder as a notebook (or return the existing one if already registered).
    public Notebook AddOrGetNotebook(string folderPath)
    {
        if (FindNotebookByPath(folderPath) is { } existing) return existing;

        var normalized = System.IO.Path.GetFullPath(folderPath).TrimEnd('\\', '/');
        var nb = NewNotebook(normalized);
        Notebooks.Add(nb);
        Save();
        return nb;
    }

    public void RemoveNotebook(Notebook notebook)
    {
        Notebooks.Remove(notebook);
        if (_state.ActiveNotebookId == notebook.Id)
            _state.ActiveNotebookId = null;
        if (TrySave()) NotebookCoverService.Cleanup([notebook.CoverImagePath, notebook.CoverSourcePath], Notebooks);
    }

    public void TouchActive(string id)
    {
        var nb = Notebooks.FirstOrDefault(n => n.Id == id);
        if (nb is not null) nb.LastOpened = DateTimeOffset.Now;
        _state.ActiveNotebookId = id;
        Save();
    }

    // The editor is now notebook-independent (a single global tab session, absolute paths),
    // so the open-tab set lives at the app root rather than per-notebook.
    public IReadOnlyList<string> OpenFiles => _state.OpenFiles;
    public string? ActiveFile => _state.ActiveFile;

    // Remember the full set of open tabs (in order) + which is active, so the whole editor
    // session can be reopened next launch. No-op (no save) when nothing actually changed,
    // to avoid churn from rapid tab switches.
    public void SetActiveOpenFiles(IReadOnlyList<string> openFiles, string? activeFile)
    {
        if (_state.ActiveFile == activeFile && _state.OpenFiles.SequenceEqual(openFiles)) return;
        _state.OpenFiles = openFiles.ToList();
        _state.ActiveFile = activeFile;
        Save();
    }

    private static Notebook NewNotebook(string path) => new()
    {
        Id = Guid.NewGuid().ToString("N"),
        Name = System.IO.Path.GetFileName(path.TrimEnd('\\', '/')) is { Length: > 0 } n ? n : path,
        Path = path,
        CreatedAt = DateTimeOffset.Now,
        LastOpened = default,
    };

    // Serialized shape of settings.json.
    private sealed class AppState
    {
        public int NotebookViewMode { get; set; }
        public Dictionary<int, List<string>>? NotebookSortOrders { get; set; }
        public string Theme { get; set; } = "System";
        public string? ActiveNotebookId { get; set; }
        public string? LastWorkspacePath { get; set; }
        public bool CreateInNewSubfolder { get; set; } = true;
        public string? DefaultParentDir { get; set; }
        public string? DraftFolderPath { get; set; }
        public int DraftCloseBehavior { get; set; } = 0;
        public string EditorFontFamily { get; set; } = "'Segoe UI Variable', system-ui, sans-serif";
        public int EditorFontSize { get; set; } = 15;
        public int EditorLineWidth { get; set; } = 800;
        public int AutoSaveDebounceMs { get; set; } = 500;
        public int ExternalChangeBehavior { get; set; }
        public int? ExternalChangePolicy { get; set; }
        public bool EditorShowLineNumbers { get; set; } = true;
        public int EditorSourceLineNumberMode { get; set; }
        public bool EditorFirstLineIndent { get; set; } = false;
        public bool EditorAutoSelectionMenu { get; set; }
        public bool EditorShowFormattingToolbar { get; set; }
        public int EditorToolbarTransparency { get; set; } = 10;
        // 仅供旧设置迁移；新版本只保存菜单背景风格。
        public int? EditorMenuTransparency { get; set; }
        public bool EditorUseAcrylicMenus { get; set; }
        public int EditorContextMenuColumns { get; set; } = 4;
        public string[]? EditorContextCommands { get; set; }
        public string[]? EditorToolbarCommands { get; set; }
        public bool EditorImageDeleteConfirm { get; set; } = true;
        public bool EditorGalleryDeleteConfirm { get; set; } = true;
        public bool EditorCodeBlockDeleteConfirm { get; set; } = true;
        public bool EditorMathBlockDeleteConfirm { get; set; } = true;
        public bool EditorTableDeleteConfirm { get; set; } = true;
        public bool EditorHtmlBlockDeleteConfirm { get; set; } = true;
        public bool EditorDetailsBlockDeleteConfirm { get; set; } = true;
        public bool EditorHorizontalRuleDeleteConfirm { get; set; } = true;
        public int ImageStorageMode { get; set; } = 4; // 默认 .mica 统一管理
        public double EditorZoom { get; set; } = 1.0;
        public bool EditorZoomWheelEnabled { get; set; } = true;
        public int TabCloseButtonMode { get; set; } = 0;
        public double SidebarWidth { get; set; } = 280;
        public bool ShowTitleBarNotebookName { get; set; } = true;
        public int FileDeleteMode { get; set; } = 0;
        public int NotebookDeleteMode { get; set; } = 0;
        public bool OpenNoteAfterCreate { get; set; } = true;
        public int OpenFileTrigger { get; set; } = 0;
        public int OpenFolderBehavior { get; set; } = 2;
        public int NewNotebookEntry { get; set; } = 0;
        public bool OutlineShowLevels { get; set; }
        public bool OutlineHierarchy { get; set; }
        public bool RestoreLastNotebook { get; set; } = true;
        public bool CheckForUpdates { get; set; } = true;
        public bool DownloadUpdatesAutomatically { get; set; }
        public List<string> NavOrder { get; set; } = ["Files", "Outline"];
        // Global editor session (absolute paths) — notebook-independent so open tabs
        // survive switching the active notebook. (Notebook.OpenFiles/ActiveFile are now
        // unused, kept only for json back-compat.)
        public bool ShowSidebarSearch { get; set; } = true;
        public bool ShowSidebarStarred { get; set; } = true;
        public bool ShowSidebarRecent { get; set; } = true;
        public bool ShowSidebarNotebooks { get; set; } = true;
        public List<string> RecentFiles { get; set; } = [];
        public List<string> RecentFolders { get; set; } = [];
        public List<PathShortcut> StarredPaths { get; set; } = [];
        public List<string> OpenFiles { get; set; } = [];
        public string? ActiveFile { get; set; }
        public List<Notebook> Notebooks { get; set; } = [];
    }
}
