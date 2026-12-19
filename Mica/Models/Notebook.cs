using System.ComponentModel;
using System.Text.Json.Serialization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;

namespace Mica.Models;

// A notebook = one folder the user works in. The list of notebooks plus which one
// is active is persisted in settings.json (see SettingsService). NoteCount is a
// transient UI-only value computed when the home page is shown, not persisted.
public sealed class Notebook : INotifyPropertyChanged
{
    public required string Id { get; set; }

    private string _name = "";
    public required string Name
    {
        get => _name;
        set { if (_name != value) { _name = value; OnChanged(nameof(Name)); OnChanged(nameof(Initial)); } }
    }

    private string _path = "";
    public required string Path
    {
        get => _path;
        set { if (_path != value) { _path = value; OnChanged(nameof(Path)); } }
    }

    // Free-form description shown (truncated) on the card and in full on the
    // detail page. Persisted.
    private string _description = "";
    public string Description
    {
        get => _description;
        set
        {
            if (_description != value)
            {
                _description = value;
                OnChanged(nameof(Description));
                OnChanged(nameof(ShortDescription));
                OnChanged(nameof(HasDescription));
            }
        }
    }

    // 显示图路径；旧版本可继续保存外部原图，重新调整时才迁入受管封面目录。
    private string? _coverImagePath;
    public string? CoverImagePath
    {
        get => _coverImagePath;
        set
        {
            if (_coverImagePath != value)
            {
                _coverImagePath = value;
                OnChanged(nameof(CoverImagePath));
                OnChanged(nameof(HasCover));
                OnChanged(nameof(CoverImage));
                OnChanged(nameof(CoverVisibility));
                OnChanged(nameof(PlaceholderVisibility));
            }
        }
    }

    public string? CoverSourcePath { get; set; }
    public NotebookCoverCrop? CoverCrop { get; set; }

    public DateTimeOffset CreatedAt { get; set; }

    private DateTimeOffset _lastOpened;
    public DateTimeOffset LastOpened
    {
        get => _lastOpened;
        set
        {
            if (_lastOpened == value) return;
            _lastOpened = value;
            OnChanged(nameof(LastOpened)); OnChanged(nameof(LastOpenedText)); OnChanged(nameof(StateText));
        }
    }

    [JsonIgnore] public bool IsStarred { get; private set; }
    [JsonIgnore] public bool IsCurrentWorkspace { get; private set; }
    [JsonIgnore] public bool? PathAvailable { get; private set; }
    [JsonIgnore] public bool StatisticsReady { get; private set; }
    [JsonIgnore] public bool StatisticsPartial { get; private set; }
    [JsonIgnore] public string LastOpenedText => LastOpened == default ? "从未打开" : LastOpened.LocalDateTime.ToString("yyyy-MM-dd HH:mm");
    [JsonIgnore] public bool OpenedRecently => LastOpened != default && (DateTime.Today - LastOpened.LocalDateTime.Date).Days is >= 0 and < 7;
    [JsonIgnore] public string StateText => string.Join(" · ", new[]
    {
        PathAvailable == false ? "路径不可用" : null,
        IsCurrentWorkspace ? "当前工作区" : null,
        IsStarred ? "星标" : null,
        OpenedRecently ? (LastOpened.LocalDateTime.Date == DateTime.Today ? "今天打开" : "近期打开") : null,
    }.Where(text => text is not null));

    public void UpdatePresentation(bool starred, bool currentWorkspace)
    {
        if (IsStarred == starred && IsCurrentWorkspace == currentWorkspace) return;
        IsStarred = starred; IsCurrentWorkspace = currentWorkspace;
        OnChanged(nameof(IsStarred)); OnChanged(nameof(IsCurrentWorkspace)); OnChanged(nameof(StateText));
    }

    public void UpdateStatistics(int notes, bool available, bool partial = false)
    {
        NoteCount = notes; PathAvailable = available; StatisticsReady = true; StatisticsPartial = partial;
        OnChanged(nameof(StatisticsReady)); OnChanged(nameof(PathAvailable)); OnChanged(nameof(CountText)); OnChanged(nameof(StateText));
    }

    // Relative paths (within this notebook's folder) of every note open in a tab when
    // the notebook was last left, in tab order. Restored on launch when "恢复上次笔记本"
    // is on. ActiveFile is the one that was selected.
    public List<string> OpenFiles { get; set; } = [];
    public string? ActiveFile { get; set; }

    private int _noteCount;
    [JsonIgnore]
    public int NoteCount
    {
        get => _noteCount;
        set { if (_noteCount != value) { _noteCount = value; OnChanged(nameof(NoteCount)); OnChanged(nameof(CountText)); } }
    }

    // Friendly first letter for the placeholder cover until a real cover lands.
    [JsonIgnore]
    public string Initial => string.IsNullOrEmpty(Name) ? "?" : Name.Substring(0, 1).ToUpperInvariant();

    [JsonIgnore]
    public string CountText => PathAvailable == false ? "— 篇笔记" : StatisticsReady ? $"{(StatisticsPartial ? "至少 " : "")}{NoteCount} 篇笔记" : "正在统计";

    [JsonIgnore]
    public bool HasCover => !string.IsNullOrWhiteSpace(CoverImagePath) && File.Exists(CoverImagePath);

    // The cover bitmap (or null → the initial-letter placeholder shows instead).
    [JsonIgnore]
    public ImageSource? CoverImage => HasCover ? new BitmapImage(new Uri(CoverImagePath!)) { DecodePixelWidth = 1024 } : null;

    [JsonIgnore]
    public Visibility CoverVisibility => HasCover ? Visibility.Visible : Visibility.Collapsed;

    [JsonIgnore]
    public Visibility PlaceholderVisibility => HasCover ? Visibility.Collapsed : Visibility.Visible;

    [JsonIgnore]
    public bool HasDescription => !string.IsNullOrWhiteSpace(Description);

    // Card-friendly one-liner. The card itself trims with an ellipsis, so we just
    // hand over the text (or a placeholder when empty).
    [JsonIgnore]
    public string ShortDescription => string.IsNullOrWhiteSpace(Description) ? "暂无简介" : Description;

    [JsonIgnore]
    public string CreatedText => CreatedAt == default ? "" : $"创建于 {CreatedAt.LocalDateTime:yyyy-MM-dd}";

    public event PropertyChangedEventHandler? PropertyChanged;

    private void OnChanged(string prop) =>
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(prop));
}
