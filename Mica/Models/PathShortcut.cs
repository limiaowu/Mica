using System.Text.Json.Serialization;
using System.Collections.ObjectModel;
using System.ComponentModel;
using Microsoft.UI.Xaml;

namespace Mica.Models;

// 只保存路径和类型，不持有控件，也不为收藏目录常驻文件监视器。
public sealed record PathShortcut(string Path, bool IsDirectory)
{
    // 笔记本身份按当前注册表投影，不写回历史路径数据。
    [JsonIgnore] public string? NotebookName { get; init; }
    [JsonIgnore] public bool IsNotebook => NotebookName is not null;
    [JsonIgnore] public string DisplayName => NotebookName ?? (System.IO.Path.GetFileName(Path) is { Length: > 0 } name ? name : Path);
    [JsonIgnore] public string ParentPath => System.IO.Path.GetDirectoryName(Path) ?? Path;
    [JsonIgnore] public string Location => IsDirectory ? Path : ParentPath;
    [JsonIgnore] public string IconName => IsNotebook ? "notebook" : IsDirectory ? "folder" : "markdown";
}

public sealed class PathShortcutGroup(string title, IEnumerable<PathShortcut> paths) : ObservableCollection<PathShortcut>(paths)
{
    public string Title { get; } = title;
    public string IconName => Title == "笔记本" ? "notebook" : Title == "文件夹" ? "folder" : "markdown";
    public Visibility Visibility => Count > 0 ? Visibility.Visible : Visibility.Collapsed;

    protected override void OnPropertyChanged(PropertyChangedEventArgs e)
    {
        base.OnPropertyChanged(e);
        if (e.PropertyName == nameof(Count)) base.OnPropertyChanged(new(nameof(Visibility)));
    }
}
