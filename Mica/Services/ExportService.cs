using System.Security.Cryptography;
using System.Text.Json;
using Mica.Models;

namespace Mica.Services;

// 导出只在独立临时目录写入，确认后整体复制到新目录；不调用资产搬运或修改源文件。
public static class ExportService
{
    public sealed record Note(string Source, string Relative, string RootRelative);
    public sealed record NotebookInfo(string Relative, string Name, string Description, string? Cover,
        string? CoverSource = null, NotebookCoverCrop? CoverCrop = null);
    public sealed record Manifest(int Version, string Layout, List<NotebookInfo> Notebooks);
    public sealed record Plan(List<Note> Notes, List<NotebookInfo> Notebooks, Dictionary<string, string> Covers);
    public static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    public static bool Under(string path, string root) => Path.GetFullPath(path).TrimEnd('\\', '/').Equals(Path.GetFullPath(root).TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase)
        || Path.GetFullPath(path).StartsWith(Path.GetFullPath(root).TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    public static string SafeName(string name)
    {
        var value = string.Concat(name.Select(c => Path.GetInvalidFileNameChars().Contains(c) ? '_' : c)).Trim().TrimEnd('.');
        return string.IsNullOrEmpty(value) ? "笔记" : value;
    }
    public static string UniqueDirectory(string parent, string name)
    {
        var path = Path.Combine(parent, SafeName(name));
        for (var index = 2; File.Exists(path) || Directory.Exists(path); index++) path = Path.Combine(parent, $"{SafeName(name)} ({index})");
        return path;
    }
    private static IEnumerable<string> NotesIn(string root)
    {
        foreach (var file in Directory.EnumerateFiles(root).Order(StringComparer.OrdinalIgnoreCase))
            if (Path.GetExtension(file).Equals(".md", StringComparison.OrdinalIgnoreCase) && !Path.GetFileName(file).StartsWith('~') && (File.GetAttributes(file) & FileAttributes.ReparsePoint) == 0) yield return file;
        foreach (var dir in Directory.EnumerateDirectories(root).Order(StringComparer.OrdinalIgnoreCase))
            if (!Path.GetFileName(dir).StartsWith('.') && (File.GetAttributes(dir) & FileAttributes.ReparsePoint) == 0)
                foreach (var note in NotesIn(dir)) yield return note;
    }
    public static Plan CreatePlan(IEnumerable<string> sources, IEnumerable<Notebook> notebooks)
    {
        var registry = notebooks.ToList();
        var paths = sources.Select(Path.GetFullPath).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        paths = paths.Where(p => !paths.Any(other => !p.Equals(other, StringComparison.OrdinalIgnoreCase) && Directory.Exists(other) && Under(p, other))).ToList();
        var notes = new List<Note>(); var infos = new List<NotebookInfo>(); var covers = new Dictionary<string, string>();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var fileRoots = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var source in paths)
        {
            if (!Directory.Exists(source) && !File.Exists(source)) throw new FileNotFoundException("导出来源不存在", source);
            if ((File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0) throw new IOException($"请直接选择实际目录或文件：{source}");
            var isDir = Directory.Exists(source);
            if (!isDir)
            {
                if (!Path.GetExtension(source).Equals(".md", StringComparison.OrdinalIgnoreCase)) continue;
                var fileRoot = registry.Where(nb => Under(source, nb.Path)).OrderByDescending(nb => nb.Path.Length).FirstOrDefault()?.Path ?? Path.GetDirectoryName(source)!;
                if (!fileRoots.TryGetValue(fileRoot, out var fileName))
                {
                    var baseName = SafeName(new DirectoryInfo(fileRoot).Name); fileName = baseName;
                    for (var i = 2; !names.Add(fileName); i++) fileName = $"{baseName} ({i})";
                    fileRoots[fileRoot] = fileName;
                }
                notes.Add(new Note(source, Path.Combine(fileName, Path.GetRelativePath(fileRoot, source)), fileName)); continue;
            }
            var name = SafeName(isDir ? new DirectoryInfo(source).Name : Path.GetFileNameWithoutExtension(source));
            var unique = name; for (var i = 2; !names.Add(unique); i++) unique = $"{name} ({i})";
            foreach (var file in NotesIn(source)) notes.Add(new Note(file, Path.Combine(unique, Path.GetRelativePath(source, file)), unique));
            foreach (var nb in registry.Where(n => Under(n.Path, source)))
            {
                var inside = Path.GetRelativePath(source, nb.Path);
                var relative = inside == "." ? unique : Path.Combine(unique, inside);
                string? cover = null;
                if (nb.CoverImagePath is { } original && File.Exists(original))
                {
                    cover = Path.Combine(".mica-export", $"cover-{covers.Count + 1}{Path.GetExtension(original)}"); covers[cover] = original;
                }
                string? coverSource = null;
                if (cover is not null && nb.CoverSourcePath is { } sourceImage && File.Exists(sourceImage))
                {
                    coverSource = Path.Combine(".mica-export", $"cover-{covers.Count + 1}-source{Path.GetExtension(sourceImage)}");
                    covers[coverSource] = sourceImage;
                }
                infos.Add(new NotebookInfo(relative, nb.Name, nb.Description, cover, coverSource, nb.CoverCrop));
            }
        }
        // 嵌套笔记本的 .mica 必须在其自身根下，否则重新注册后资产维护会把它当成外部引用。
        notes = notes.Select(n => n with { RootRelative = infos.Where(info => Under(n.Relative, info.Relative)).OrderByDescending(info => info.Relative.Length).FirstOrDefault()?.Relative ?? n.RootRelative }).ToList();
        return new Plan(notes, infos, covers);
    }
    public static string AssetFolder(Note note, bool mica)
    {
        if (!mica) return Path.Combine(Path.GetDirectoryName(note.Relative)!, Path.GetFileNameWithoutExtension(note.Relative) + ".assets");
        var inside = Path.GetRelativePath(note.RootRelative, note.Relative);
        return Path.Combine(note.RootRelative, ".mica", "assets", Path.ChangeExtension(inside, null));
    }
    public static string CheckedPath(string root, string relative)
    {
        if (Path.IsPathRooted(relative)) throw new IOException("导出清单不能包含绝对路径。");
        var path = Path.GetFullPath(Path.Combine(root, relative));
        if (!Under(path, root)) throw new IOException("导出清单路径超出所选目录。");
        return path;
    }
    public static async Task CopyTreeAsync(string source, string target, CancellationToken ct)
    {
        if ((File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0) throw new IOException("导入不支持符号链接目录。");
        Directory.CreateDirectory(target);
        foreach (var file in Directory.EnumerateFiles(source))
        {
            ct.ThrowIfCancellationRequested();
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) throw new IOException("导入不支持符号链接文件。");
            await using var input = File.OpenRead(file);
            await using var output = new FileStream(Path.Combine(target, Path.GetFileName(file)), FileMode.CreateNew);
            await input.CopyToAsync(output, ct);
        }
        foreach (var dir in Directory.EnumerateDirectories(source)) await CopyTreeAsync(dir, Path.Combine(target, Path.GetFileName(dir)), ct);
    }
    public static async Task CommitTreeAsync(string source, string target, CancellationToken ct)
    {
        var parent = Path.GetDirectoryName(Path.GetFullPath(target))!;
        var staging = Path.Combine(parent, ".mica-export-" + Guid.NewGuid().ToString("N"));
        try
        {
            await CopyTreeAsync(source, staging, ct);
            ct.ThrowIfCancellationRequested();
            Directory.Move(staging, target);
        }
        finally { if (Under(staging, parent) && Directory.Exists(staging)) Directory.Delete(staging, true); }
    }
    public static string Digest(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
}
