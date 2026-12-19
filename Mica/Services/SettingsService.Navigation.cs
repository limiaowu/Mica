using Mica.Models;

namespace Mica.Services;

public sealed partial class SettingsService
{
    public event Action<string, string, bool>? NavigationPathsRetargeted;
    public event Action? SidebarFeaturesChanged;
    public bool ShowSidebarSearch
    {
        get => _state.ShowSidebarSearch;
        set
        {
            if (_state.ShowSidebarSearch == value) return;
            _state.ShowSidebarSearch = value;
            Save();
            SidebarFeaturesChanged?.Invoke();
        }
    }

    public bool ShowSidebarStarred
    {
        get => _state.ShowSidebarStarred;
        set
        {
            if (_state.ShowSidebarStarred == value) return;
            _state.ShowSidebarStarred = value;
            Save();
            SidebarFeaturesChanged?.Invoke();
        }
    }

    public bool ShowSidebarRecent
    {
        get => _state.ShowSidebarRecent;
        set
        {
            if (_state.ShowSidebarRecent == value) return;
            _state.ShowSidebarRecent = value;
            Save();
            SidebarFeaturesChanged?.Invoke();
        }
    }

    public bool ShowSidebarNotebooks
    {
        get => _state.ShowSidebarNotebooks;
        set
        {
            if (_state.ShowSidebarNotebooks == value) return;
            _state.ShowSidebarNotebooks = value;
            Save();
            SidebarFeaturesChanged?.Invoke();
        }
    }

    private const int RecentEntryLimit = 20;
    public IReadOnlyList<string> RecentFiles => _state.RecentFiles;
    public IReadOnlyList<string> RecentFolders => _state.RecentFolders;
    public IReadOnlyList<PathShortcut> StarredPaths => _state.StarredPaths;
    public event Action? NavigationEntriesChanged;

    private static string? ShortcutPath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path) || !System.IO.Path.IsPathFullyQualified(path)) return null;
        try { return System.IO.Path.TrimEndingDirectorySeparator(System.IO.Path.GetFullPath(path)); }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or System.IO.PathTooLongException) { return null; }
    }

    private static List<string> CleanRecent(IEnumerable<string>? paths) => (paths ?? [])
        .Select(ShortcutPath).OfType<string>().Distinct(StringComparer.OrdinalIgnoreCase).Take(RecentEntryLimit).ToList();

    private void InitializeNavigationEntries()
    {
        // 旧设置没有这些字段；保留失效路径供用户主动移除，不在启动时逐项探测磁盘。
        _state.RecentFiles = CleanRecent(_state.RecentFiles);
        _state.RecentFolders = CleanRecent(_state.RecentFolders);
        _state.StarredPaths = (_state.StarredPaths ?? []).Where(p => p is not null && ShortcutPath(p.Path) is not null)
            .Select(p => p with { Path = ShortcutPath(p.Path)! }).DistinctBy(p => p.Path, StringComparer.OrdinalIgnoreCase).ToList();
    }

    public void RecordRecentFile(string path)
    {
        if (ShortcutPath(path) is not { } full || IsDraftPath(full)) return;
        RecordRecent(_state.RecentFiles, full);
    }

    public void RecordRecentFolder(string path)
    {
        if (ShortcutPath(path) is { } full) RecordRecent(_state.RecentFolders, full);
    }

    private void RecordRecent(List<string> entries, string path)
    {
        if (entries.Count > 0 && string.Equals(entries[0], path, StringComparison.OrdinalIgnoreCase)) return;
        entries.RemoveAll(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase));
        entries.Insert(0, path);
        if (entries.Count > RecentEntryLimit) entries.RemoveRange(RecentEntryLimit, entries.Count - RecentEntryLimit);
        SaveNavigationEntries();
    }

    public bool IsStarred(string path) => ShortcutPath(path) is { } full &&
        _state.StarredPaths.Any(p => string.Equals(p.Path, full, StringComparison.OrdinalIgnoreCase));

    public void ToggleStarred(string path, bool isDirectory)
    {
        if (ShortcutPath(path) is not { } full) return;
        if (_state.StarredPaths.RemoveAll(p => string.Equals(p.Path, full, StringComparison.OrdinalIgnoreCase)) == 0)
            _state.StarredPaths.Add(new PathShortcut(full, isDirectory));
        SaveNavigationEntries();
    }

    public void RemoveShortcut(string path, bool isDirectory)
    {
        var recent = isDirectory ? _state.RecentFolders : _state.RecentFiles;
        recent.RemoveAll(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase));
        _state.StarredPaths.RemoveAll(p => string.Equals(p.Path, path, StringComparison.OrdinalIgnoreCase));
        SaveNavigationEntries();
    }

    public void ClearRecent(bool folders)
    {
        (folders ? _state.RecentFolders : _state.RecentFiles).Clear();
        SaveNavigationEntries();
    }

    public void RemoveRecent(string path, bool isDirectory)
    {
        (isDirectory ? _state.RecentFolders : _state.RecentFiles)
            .RemoveAll(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase));
        SaveNavigationEntries();
    }

    public void ClearAllRecent()
    {
        _state.RecentFiles.Clear();
        _state.RecentFolders.Clear();
        SaveNavigationEntries();
    }

    public void RetargetNavigationPaths(string oldPath, string newPath, bool isDirectory)
    {
        if (ShortcutPath(oldPath) is not { } oldFull || ShortcutPath(newPath) is not { } newFull) return;
        NavigationPathsRetargeted?.Invoke(oldFull, newFull, isDirectory);
        var prefix = oldFull + System.IO.Path.DirectorySeparatorChar;
        bool changed = false;
        string Map(string path)
        {
            string mapped = string.Equals(path, oldFull, StringComparison.OrdinalIgnoreCase) ? newFull
                : isDirectory && path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
                    ? System.IO.Path.Combine(newFull, path[prefix.Length..]) : path;
            changed |= mapped != path;
            return mapped;
        }
        if (_state.LastWorkspacePath is { Length: > 0 } workspace)
            _state.LastWorkspacePath = Map(workspace);
        _state.RecentFiles = _state.RecentFiles.Select(Map).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        _state.RecentFolders = _state.RecentFolders.Select(Map).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        _state.StarredPaths = _state.StarredPaths.Select(p => p with { Path = Map(p.Path) })
            .DistinctBy(p => p.Path, StringComparer.OrdinalIgnoreCase).ToList();
        if (changed) SaveNavigationEntries();
    }

    private void SaveNavigationEntries()
    {
        Save();
        NavigationEntriesChanged?.Invoke();
    }
}
