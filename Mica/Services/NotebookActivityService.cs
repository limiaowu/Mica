using System.Text.Json;
using Microsoft.UI.Xaml;
using Serilog;

namespace Mica.Services;

// 只保存本地日期、笔记身份和数量，不保存正文。文件改名保持身份，历史归属不重写。
public sealed class NotebookActivityService
{
    private sealed class State
    {
        public State() { }
        public DateTimeOffset? Started { get; set; }
        public Dictionary<string, string> Paths { get; set; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, Dictionary<string, HashSet<string>>> Books { get; set; } = [];
    }
    private readonly SettingsService _settings;
    private readonly object _gate = new(), _writeGate = new();
    private readonly DispatcherTimer _timer = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly string _file = Path.Combine(AppPaths.Data, "notebook-activity.json");
    private State _state = new();
    private long _revision, _written = -1;
    public bool Available { get; private set; } = true;

    public NotebookActivityService(SettingsService settings)
    {
        _settings = settings;
        try
        {
            if (File.Exists(_file)) _state = JsonSerializer.Deserialize<State>(File.ReadAllText(_file)) ?? throw new IOException("活动记录无效");
            if (_state.Paths is null || _state.Books is null
                || _state.Books.Values.Any(days => days is null || days.Values.Any(notes => notes is null))) throw new IOException("活动记录结构无效");
            _state.Paths = new(_state.Paths, StringComparer.OrdinalIgnoreCase);
        }
        catch (Exception ex) { _state = new(); Available = false; Log.Warning(ex, "Could not load notebook activity; original file retained"); }
        _timer.Tick += (_, _) => { _timer.Stop(); var snapshot = Snapshot(); _ = Task.Run(() => Write(snapshot)); };
        AppDomain.CurrentDomain.ProcessExit += (_, _) => { if (Available) Write(Snapshot()); };
        settings.NavigationPathsRetargeted += Retarget;
        if (Available && _state.Started is null) { _state.Started = DateTimeOffset.Now; Changed(); }
    }

    private void Changed() { _revision++; _timer.Stop(); _timer.Start(); }
    public void Record(string path)
    {
        if (!Available || _settings.IsDraftPath(path) || !Path.GetExtension(path).Equals(".md", StringComparison.OrdinalIgnoreCase)) return;
        var full = Path.GetFullPath(path);
        var owner = _settings.Notebooks.Where(n => full.StartsWith(Path.TrimEndingDirectorySeparator(n.Path) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(n => n.Path.Length).FirstOrDefault();
        if (owner is null) return;
        lock (_gate)
        {
            if (!_state.Paths.TryGetValue(full, out var identity)) _state.Paths[full] = identity = Guid.NewGuid().ToString("N");
            if (!_state.Books.TryGetValue(owner.Id, out var days)) _state.Books[owner.Id] = days = [];
            var today = DateTime.Today.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture);
            if (!days.TryGetValue(today, out var notes)) days[today] = notes = [];
            if (notes.Add(identity)) Changed();
        }
    }

    private void Retarget(string oldPath, string newPath, bool directory)
    {
        if (!Available) return;
        lock (_gate)
        {
            bool changed = false;
            var prefix = Path.TrimEndingDirectorySeparator(oldPath) + Path.DirectorySeparatorChar;
            foreach (var pair in _state.Paths.ToArray())
            {
                var exact = pair.Key.Equals(oldPath, StringComparison.OrdinalIgnoreCase);
                if (!exact && !(directory && pair.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))) continue;
                var target = exact ? newPath : Path.Combine(newPath, Path.GetRelativePath(oldPath, pair.Key));
                _state.Paths.Remove(pair.Key); _state.Paths[target] = pair.Value; changed = true;
            }
            if (changed) Changed();
        }
    }

    // 返回脱离内部集合的年度快照；无记录日期保持空白，不按文件修改时间补历史。
    public IReadOnlyDictionary<DateOnly, int> GetYear(string id, int year)
    {
        lock (_gate)
        {
            var result = new Dictionary<DateOnly, int>();
            if (_state.Books.TryGetValue(id, out var days))
                foreach (var pair in days)
                    if (DateOnly.TryParseExact(pair.Key, "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture,
                        System.Globalization.DateTimeStyles.None, out var date) && date.Year == year)
                        result[date] = pair.Value.Count;
            return result;
        }
    }
    public int FirstYear { get { lock (_gate) return Math.Min(DateTime.Today.Year, _state.Started?.LocalDateTime.Year ?? DateTime.Today.Year); } }
    private (long Revision, string Json) Snapshot()
    { lock (_gate) return (_revision, JsonSerializer.Serialize(_state)); }
    private void Write((long Revision, string Json) snapshot)
    {
        lock (_writeGate)
        {
            if (snapshot.Revision <= _written) return;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(_file)!);
                File.WriteAllText(_file + ".tmp", snapshot.Json);
                File.Move(_file + ".tmp", _file, true); _written = snapshot.Revision;
            }
            catch (Exception ex) { Log.Warning(ex, "Could not save notebook activity"); }
        }
    }
}
