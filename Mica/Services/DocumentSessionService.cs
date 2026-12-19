using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Mica.Services;

// 只保存已访问标签的文本会话，不创建额外编辑器。磁盘指纹是保存前置条件，监视仅负责及时提示。
public sealed class DocumentSessionService : IDisposable
{
    public sealed record Load(string relPath, string body, string session, bool paused = false);
    public sealed record Conflict(string Path, string Local, string? Disk, string DiskHash, string Session);
    private sealed class Entry
    {
        public Entry() { }
        public string Path { get; set; } = "";
        public string BaseHash { get; set; } = "";
        public string BaseBody { get; set; } = "";
        public string Local { get; set; } = "";
        public string Session { get; set; } = Guid.NewGuid().ToString("N");
        public long Edit { get; set; }
        public bool Conflict { get; set; }
        public string? Disk { get; set; }
        public string DiskHash { get; set; } = "";
    }
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, FileSystemWatcher> _watchers = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly string _recoveryDir = System.IO.Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Mica", "Conflicts");
    private int _changed = 1;
    private DateTime _lastScan;
    public static string Key(string path) => System.IO.Path.GetFullPath(path);
    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));
    private string RecoveryPath(string path) => System.IO.Path.Combine(_recoveryDir,
        Hash(Encoding.UTF8.GetBytes(Key(path).ToUpperInvariant())) + ".json");

    public bool HasRecovery(string path) => File.Exists(RecoveryPath(path));
    // 首次运行尚未产生恢复目录也是正常状态；File.Delete 只容忍文件缺失，不容忍父目录缺失。
    private void DeleteRecovery(string path)
    {
        try { File.Delete(RecoveryPath(path)); }
        catch (DirectoryNotFoundException) { }
        catch (FileNotFoundException) { }
    }
    public IEnumerable<string> RecoveryPaths()
    {
        if (!Directory.Exists(_recoveryDir)) return [];
        var paths = new List<string>();
        foreach (var file in Directory.EnumerateFiles(_recoveryDir, "*.json"))
        {
            try
            {
                var e = JsonSerializer.Deserialize<Entry>(File.ReadAllText(file));
                if (e is not null && System.IO.Path.IsPathRooted(e.Path)) paths.Add(e.Path);
            }
            catch (Exception ex) { Serilog.Log.Warning(ex, "读取恢复文件失败: {File}", file); }
        }
        return paths;
    }

    // 恢复副本不是冲突证据。关闭前只排除与磁盘逐字相同的副本，真实差异仍须用户处理。
    public async Task<bool> HasPendingRecoveryAsync(string path)
    {
        await _gate.WaitAsync();
        try { return await RevalidateRecovery(path); }
        finally { _gate.Release(); }
    }

    public async Task<string[]> PendingRecoveryPathsAsync()
    {
        await _gate.WaitAsync();
        try
        {
            var pending = new List<string>();
            foreach (var path in RecoveryPaths())
                if (await RevalidateRecovery(path)) pending.Add(path);
            return pending.ToArray();
        }
        finally { _gate.Release(); }
    }

    private async Task<bool> RevalidateRecovery(string path)
    {
        path = Key(path);
        if (!HasRecovery(path)) return false;
        try
        {
            var entry = _entries.GetValueOrDefault(path)
                ?? JsonSerializer.Deserialize<Entry>(await File.ReadAllTextAsync(RecoveryPath(path)));
            if (entry is null) return true;
            var disk = await ReadDisk(path);
            if (disk.Body is null || disk.Body != entry.Local) return true;
            entry.BaseBody = disk.Body; entry.BaseHash = disk.Hash;
            entry.Conflict = false; entry.Disk = null; entry.DiskHash = "";
            DeleteRecovery(path);
            return false;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            Serilog.Log.Warning(ex, "无法核验恢复副本，继续保留: {Path}", path);
            return true;
        }
    }

    private static async Task<(string? Body, string Hash)> ReadDisk(string path)
    {
        try
        {
            // 不与外部写入共享句柄：遇到写入中/原子替换中的文件，留待下一轮重试。
            await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 4096, true);
            using var bytes = new MemoryStream();
            await stream.CopyToAsync(bytes);
            var data = bytes.ToArray();
            using var reader = new StreamReader(new MemoryStream(data), Encoding.UTF8, true);
            return (await reader.ReadToEndAsync(), Hash(data));
        }
        catch (FileNotFoundException) { return (null, "missing"); }
        catch (DirectoryNotFoundException) { return (null, "missing"); }
    }

    private void Watch(string path)
    {
        var dir = System.IO.Path.GetDirectoryName(path)!;
        if (_watchers.ContainsKey(dir) || !Directory.Exists(dir)) return;
        try
        {
            var watcher = new FileSystemWatcher(dir)
            {
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size,
                IncludeSubdirectories = false,
            };
            FileSystemEventHandler changed = (_, _) => Interlocked.Exchange(ref _changed, 1);
            watcher.Changed += changed; watcher.Created += changed; watcher.Deleted += changed;
            watcher.Renamed += (_, _) => Interlocked.Exchange(ref _changed, 1);
            watcher.Error += (_, _) => Interlocked.Exchange(ref _changed, 1);
            watcher.EnableRaisingEvents = true;
            _watchers.Add(dir, watcher);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
        { Serilog.Log.Warning(ex, "文件内容监视不可用，使用定期校验: {Path}", dir); }
    }

    // 导出只读取快照，不重建 session、不保存磁盘，避免批量导出使编辑中的旧 token 失效。
    public async Task<string> ReadForExportAsync(string path)
    {
        path = Key(path);
        await _gate.WaitAsync();
        try
        {
            if (_entries.TryGetValue(path, out var entry))
            {
                await CheckEntry(entry);
                if (entry.Conflict) throw new IOException($"请先处理文件冲突再导出：{path}");
                return entry.Local;
            }
            if (HasRecovery(path)) throw new IOException($"此笔记有待恢复的内容，请先打开并处理：{path}");
            return await File.ReadAllTextAsync(path);
        }
        finally { _gate.Release(); }
    }

    public async Task<Load> OpenAsync(string path)
    {
        path = Key(path);
        await _gate.WaitAsync();
        try
        {
            if (!_entries.TryGetValue(path, out var e))
            {
                if (HasRecovery(path))
                {
                    e = JsonSerializer.Deserialize<Entry>(await File.ReadAllTextAsync(RecoveryPath(path)))
                        ?? throw new IOException("冲突恢复文件为空。");
                    e.Path = path;
                    // 恢复记录不等于外部冲突：磁盘仍是原基准时恢复本地内容即可。
                    var disk = await ReadDisk(path);
                    e.Conflict = disk.Body is null || (disk.Body != e.BaseBody && disk.Body != e.Local);
                    e.Disk = e.Conflict ? disk.Body : null;
                    e.DiskHash = e.Conflict ? disk.Hash : "";
                    if (!e.Conflict)
                    {
                        e.BaseBody = disk.Body!;
                        e.BaseHash = disk.Hash;
                    }
                }
                else
                {
                    var disk = await ReadDisk(path);
                    if (disk.Body is null) throw new FileNotFoundException("文件已不存在。", path);
                    e = new Entry { Path = path, Local = disk.Body, BaseBody = disk.Body, BaseHash = disk.Hash };
                }
                _entries.Add(path, e);
            }
            await CheckEntry(e);
            e.Session = Guid.NewGuid().ToString("N");
            e.Edit = 0;
            Watch(path);
            return new Load(path, e.Local, e.Session, e.Conflict);
        }
        finally { _gate.Release(); }
    }

    internal async Task<bool> IsCurrentSessionAsync(string path, string session)
    {
        await _gate.WaitAsync();
        try { return session.Length > 0 && _entries.TryGetValue(Key(path), out var entry) && entry.Session == session; }
        finally { _gate.Release(); }
    }

    public async Task ChangeAsync(string path, string session, string body, long edit)
    {
        await _gate.WaitAsync();
        try
        {
            if (!_entries.TryGetValue(Key(path), out var e) || e.Session != session) return;
            if (edit < e.Edit) return;
            e.Edit = edit;
            if (e.Local == body) return;
            e.Local = body;
            if (e.Conflict || e.Local != e.BaseBody) await Persist(e);
            else DeleteRecovery(e.Path);
        }
        finally { _gate.Release(); }
    }

    public async Task SaveAsync(string path, string session, string body, long edit)
    {
        await _gate.WaitAsync();
        try
        {
            if (!_entries.TryGetValue(Key(path), out var e) || e.Session != session)
                throw new IOException("文档版本已更新，本次旧版本保存已取消。");
            if (edit < e.Edit) return;
            e.Edit = edit;
            e.Local = body;
            await SaveEntryAsync(e, body);
        }
        finally { _gate.Release(); }
    }

    // 后台标签保存复用当前会话，在同一把锁内读取正文并执行原有冲突校验。
    public async Task SaveRetainedAsync(string path)
    {
        await _gate.WaitAsync();
        try
        {
            if (!_entries.TryGetValue(Key(path), out var e))
            {
                // 尚未访问的恢复标签没有新输入，无需重建会话或改写原文件。
                if (HasRecovery(path)) throw new IOException("此文档有待恢复的内容，请先打开并处理。");
                if (!File.Exists(path)) throw new FileNotFoundException("原文件已不存在。", path);
                return;
            }
            await SaveEntryAsync(e, e.Local);
        }
        finally { _gate.Release(); }
    }

    // 调用方持有 _gate；显式保存与后台标签保存共用相同的磁盘/恢复保护。
    private async Task SaveEntryAsync(Entry e, string body)
    {
        if (e.Local != e.BaseBody) await Persist(e);
        if (e.Conflict) { await Persist(e); throw new IOException("文件存在外部改动，请先处理冲突。当前内容已保留。"); }
        if (body == e.BaseBody)
        {
            await CheckEntry(e);
            if (e.Conflict) throw new IOException("磁盘内容已改变，当前内容已保留。");
            DeleteRecovery(e.Path);
            return;
        }
        // 即使监视通知还没到，写入前也必须核对；同一打开句柄禁止其他进程写入/删除替换。
        try
        {
            await using var stream = new FileStream(e.Path, FileMode.Open, FileAccess.ReadWrite, FileShare.Read, 4096, true);
            using var old = new MemoryStream();
            await stream.CopyToAsync(old);
            var oldHash = Hash(old.ToArray());
            if (oldHash != e.BaseHash)
            {
                using var reader = new StreamReader(new MemoryStream(old.ToArray()), Encoding.UTF8, true);
                var oldBody = await reader.ReadToEndAsync();
                if (oldBody != e.BaseBody && oldBody != body)
                {
                    await SetConflict(e, oldBody, oldHash);
                    throw new IOException("磁盘内容已改变，已暂停保存并保留当前内容。");
                }
            }
            if (body == e.BaseBody) return;
            // 延续原保存格式：UTF-8（带 BOM）。
            var bytes = Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes(body)).ToArray();
            stream.Position = 0;
            await stream.WriteAsync(bytes);
            stream.SetLength(bytes.Length);
            await stream.FlushAsync();
            e.BaseHash = Hash(bytes); e.BaseBody = body;
            DeleteRecovery(e.Path);
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            await SetConflict(e, null, "missing");
            throw new IOException("文件已被删除或移动，当前内容已保留。", ex);
        }
    }

    private async Task SetConflict(Entry e, string? body, string hash)
    {
        e.Disk = body; e.DiskHash = hash; e.Conflict = true;
        await Persist(e);
    }
    private async Task CheckEntry(Entry e)
    {
        var disk = await ReadDisk(e.Path);
        if (disk.Body is not null && disk.Body == e.Local)
        {
            e.BaseHash = disk.Hash; e.BaseBody = disk.Body;
            e.Conflict = false; e.Disk = null; e.DiskHash = "";
            DeleteRecovery(e.Path);
            return;
        }
        if (!e.Conflict && disk.Body is not null && (disk.Body == e.BaseBody || disk.Body == e.Local))
        {
            e.BaseHash = disk.Hash; e.BaseBody = disk.Body;
            if (e.Local == disk.Body) DeleteRecovery(e.Path);
            return;
        }
        if (disk.Hash == e.BaseHash && !e.Conflict) return;
        if (e.Conflict && disk.Hash == e.DiskHash) return;
        await SetConflict(e, disk.Body, disk.Hash);
    }
    private async Task Persist(Entry e)
    {
        Directory.CreateDirectory(_recoveryDir);
        var path = RecoveryPath(e.Path);
        await File.WriteAllTextAsync(path + ".tmp", JsonSerializer.Serialize(e));
        File.Move(path + ".tmp", path, true);
    }

    public async Task<List<Conflict>> CheckAsync(IEnumerable<string> openPaths)
    {
        await _gate.WaitAsync();
        try
        {
            var open = openPaths.Select(Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var key in _entries.Keys.Where(k => !open.Contains(k)).ToArray()) _entries.Remove(key);
            var dirs = open.Select(p => System.IO.Path.GetDirectoryName(p)!).ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var dir in _watchers.Keys.Where(d => !dirs.Contains(d)).ToArray())
            { _watchers[dir].Dispose(); _watchers.Remove(dir); }
            var scan = Interlocked.Exchange(ref _changed, 0) != 0 || DateTime.UtcNow - _lastScan > TimeSpan.FromSeconds(5);
            if (scan)
            {
                _lastScan = DateTime.UtcNow;
                foreach (var e in _entries.Values)
                {
                    try { await CheckEntry(e); Watch(e.Path); }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    { Serilog.Log.Debug(ex, "稍后重新校验文件: {Path}", e.Path); Interlocked.Exchange(ref _changed, 1); }
                }
            }
            return _entries.Values.Where(e => e.Conflict).Select(e => new Conflict(e.Path, e.Local, e.Disk, e.DiskHash, e.Session)).ToList();
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> IsCleanAsync(Conflict c)
    {
        await _gate.WaitAsync();
        try { return _entries.TryGetValue(c.Path, out var e) && e.Local == e.BaseBody; }
        finally { _gate.Release(); }
    }

    public async Task<bool> IsRetainedAsync(string path, string session, string body)
    {
        await _gate.WaitAsync();
        try
        {
            // 会话更新或内存仍有正文都不代表已持久化，必须核对恢复文件或磁盘。
            if (HasRecovery(path))
            {
                var recovered = JsonSerializer.Deserialize<Entry>(await File.ReadAllTextAsync(RecoveryPath(path)));
                if (recovered?.Local == body) return true;
            }
            return (await ReadDisk(path)).Body == body;
        }
        catch (Exception ex) { Serilog.Log.Warning(ex, "无法确认恢复副本: {Path}", path); return false; }
        finally { _gate.Release(); }
    }

    // 对比窗口里的两个快照都要验证，避免看完旧对比后覆盖更新的内容。
    public async Task<Load?> ResolveAsync(Conflict c, bool useDisk, bool requireUnchangedLocal = true)
    {
        await _gate.WaitAsync();
        try
        {
            if (!_entries.TryGetValue(c.Path, out var e) || e.Session != c.Session || !e.Conflict) return null;
            var disk = await ReadDisk(c.Path);
            if (disk.Hash != c.DiskHash || (requireUnchangedLocal && e.Local != c.Local))
            { await SetConflict(e, disk.Body, disk.Hash); return null; }
            if (useDisk)
            {
                if (disk.Body is null) return null; // 删除不能当成空文件自动接受。
                e.Local = e.BaseBody = disk.Body; e.BaseHash = disk.Hash;
            }
            else
            {
                if (disk.Body is null) throw new IOException("原文件已不存在，请先将当前内容另存为。");
                await using var stream = new FileStream(c.Path, FileMode.Open, FileAccess.ReadWrite, FileShare.Read, 4096, true);
                using var old = new MemoryStream(); await stream.CopyToAsync(old);
                if (Hash(old.ToArray()) != c.DiskHash) return null;
                var bytes = Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes(e.Local)).ToArray();
                stream.Position = 0; await stream.WriteAsync(bytes); stream.SetLength(bytes.Length); await stream.FlushAsync();
                e.BaseBody = e.Local; e.BaseHash = Hash(bytes);
            }
            e.Conflict = false; e.Disk = null; e.DiskHash = "";
            e.Session = Guid.NewGuid().ToString("N");
            e.Edit = 0;
            DeleteRecovery(e.Path);
            return new Load(e.Path, e.Local, e.Session);
        }
        finally { _gate.Release(); }
    }

    // Mica 自己的搬运/维护已排空保存后重载；让新路径重新建立基准，不视为外部冲突。
    public async Task<bool> DiscardAsync(Conflict c)
    {
        await _gate.WaitAsync();
        try
        {
            if (!_entries.TryGetValue(c.Path, out var e) || e.Session != c.Session || e.Local != c.Local) return false;
            if ((await ReadDisk(c.Path)).Hash != c.DiskHash) return false;
            DeleteRecovery(c.Path); _entries.Remove(c.Path); return true;
        }
        finally { _gate.Release(); }
    }

    public async Task ForgetAsync(string path, bool discardRecovery = false)
    {
        await _gate.WaitAsync();
        try { _entries.Remove(Key(path)); if (discardRecovery) DeleteRecovery(path); }
        finally { _gate.Release(); }
    }

    // 内部删除/草稿搬走与会话失效必须持有同一把锁，阻止迟到保存和监视重建恢复文件。
    // operation 不得反向调用本服务；失败时保留原会话和恢复数据供用户处理。
    public async Task CompleteInternalRemovalAsync(string path, Func<Task> operation, bool directory = false)
    {
        path = Key(path);
        await _gate.WaitAsync();
        try
        {
            await operation();
            var affected = directory
                ? _entries.Keys.Concat(RecoveryPaths()).Where(p => p.StartsWith(path.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)).Append(path).Distinct(StringComparer.OrdinalIgnoreCase).ToArray()
                : new[] { path };
            foreach (var key in affected)
            {
                DeleteRecovery(key);
                _entries.Remove(key);
            }
        }
        finally { _gate.Release(); }
    }
    public void Dispose() { foreach (var w in _watchers.Values) w.Dispose(); _watchers.Clear(); }
}
