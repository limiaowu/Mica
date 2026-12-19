namespace Mica.Services;

// 主页和详情页共用的轻量文件属性快照；不读正文、不增加目录监视器。
internal static class NotebookInfoService
{
    internal sealed record Snapshot(int Notes, int Folders, long NoteBytes, long AttachmentBytes,
        DateTimeOffset? LastModified, bool Available, bool Partial, DateTimeOffset ScannedAt);
    private static readonly SemaphoreSlim Slots = new(2, 2);
    private static readonly object Gate = new();
    private static readonly Dictionary<string, Snapshot> Cache = new(StringComparer.OrdinalIgnoreCase);

    internal static async Task<Snapshot> GetAsync(string path, bool force, CancellationToken ct)
    {
        var root = Path.GetFullPath(path);
        lock (Gate)
            if (!force && Cache.TryGetValue(root, out var cached) && DateTimeOffset.UtcNow - cached.ScannedAt < TimeSpan.FromSeconds(30))
                return cached;
        await Slots.WaitAsync(ct);
        try
        {
            var result = await Task.Run(() => Scan(root, ct), ct);
            ct.ThrowIfCancellationRequested();
            lock (Gate)
            {
                if (Cache.Count >= 64 && !Cache.ContainsKey(root)) Cache.Remove(Cache.MinBy(pair => pair.Value.ScannedAt).Key);
                Cache[root] = result;
            }
            return result;
        }
        finally { Slots.Release(); }
    }

    private static Snapshot Scan(string root, CancellationToken ct)
    {
        int notes = 0, folders = 0;
        long noteBytes = 0, attachmentBytes = 0;
        DateTimeOffset? modified = null;
        bool partial = false;
        if (!Directory.Exists(root)) return new(0, 0, 0, 0, null, false, false, DateTimeOffset.UtcNow);
        var pending = new Stack<(string Path, bool Assets)>();
        pending.Push((root, false));
        while (pending.TryPop(out var current))
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                foreach (var entry in Directory.EnumerateFileSystemEntries(current.Path))
                {
                    ct.ThrowIfCancellationRequested();
                    try
                    {
                        var name = Path.GetFileName(entry);
                        if (name.StartsWith("~$") || name.StartsWith('~')) continue;
                        var attributes = File.GetAttributes(entry);
                        if ((attributes & FileAttributes.ReparsePoint) != 0) continue;
                        var directory = (attributes & FileAttributes.Directory) != 0;
                        if (directory && !current.Assets && name.Equals(".mica", StringComparison.OrdinalIgnoreCase))
                        {
                            var assets = Path.Combine(entry, "assets");
                            if (Directory.Exists(assets) && (File.GetAttributes(assets) & FileAttributes.ReparsePoint) == 0) pending.Push((assets, true));
                            continue;
                        }
                        if (name.StartsWith('.') || (attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0) continue;
                        if (directory)
                        {
                            if (!current.Assets) folders++;
                            pending.Push((entry, current.Assets));
                        }
                        else
                        {
                            var info = new FileInfo(entry);
                            if (!current.Assets && info.Extension.Equals(".md", StringComparison.OrdinalIgnoreCase))
                            {
                                notes++; noteBytes += info.Length;
                                var time = new DateTimeOffset(info.LastWriteTimeUtc);
                                if (modified is null || time > modified) modified = time;
                            }
                            else attachmentBytes += info.Length;
                        }
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { partial = true; }
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { partial = true; }
        }
        return new(notes, folders, noteBytes, attachmentBytes, modified, true, partial, DateTimeOffset.UtcNow);
    }

    internal static string SizeText(long bytes) => bytes < 1024 ? $"{bytes} B" : bytes < 1024L * 1024 ? $"{bytes / 1024d:0.#} KB"
        : bytes < 1024L * 1024 * 1024 ? $"{bytes / (1024d * 1024):0.#} MB" : $"{bytes / (1024d * 1024 * 1024):0.##} GB";
}
