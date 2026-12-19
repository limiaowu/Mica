using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Models;
using Mica.Services;
using Serilog;

namespace Mica.Controls;

// 信息表单中的封面草稿；与原生 ContentDialog 共用一个弹层，避免嵌套对话框丢失表单。
internal sealed class NotebookCoverForm : StackPanel, IDisposable
{
    private readonly NotebookCoverService.Draft _draft = new();
    private readonly Func<Task<string?>> _pick;
    private readonly Notebook _previewNotebook;
    internal NotebookCard PreviewCard { get; }
    private readonly TextBlock _status = new() { TextWrapping = TextWrapping.Wrap, FontSize = 12 };
    private readonly Button _choose = new() { Content = "选择图片" };
    private readonly Button _adjust = new() { Content = "调整构图" };
    private readonly Button _clear = new() { Content = "移除" };
    private ContentDialog? _dialog;
    private object? _form;
    private object? _title;
    private string _primary = "";
    private string _close = "";
    private NotebookCoverEditor? _editor;
    private NotebookCoverService.WorkingImage? _working;
    private NotebookCoverCrop _crop;
    private string? _display;
    private string? _source;
    private CancellationTokenSource? _operation;
    private Task _pending = Task.CompletedTask;
    private bool _busy;
    private bool _closed;
    private bool _formPrimaryEnabled;
    internal bool Changed { get; private set; }
    internal bool IsEditing => _editor is not null;
    internal bool IsBusy => _busy;

    internal NotebookCoverForm(Notebook? notebook, Func<Task<string?>> pick)
    {
        _previewNotebook = new Notebook { Id = "cover-draft", Name = notebook?.Name ?? "", Path = notebook?.Path ?? "",
            Description = notebook?.Description ?? "", CoverImagePath = notebook?.CoverImagePath, NoteCount = notebook?.NoteCount ?? 0,
            LastOpened = notebook?.LastOpened ?? default };
        _previewNotebook.UpdateStatistics(notebook?.NoteCount ?? 0, notebook?.PathAvailable != false, notebook?.StatisticsPartial ?? false);
        _previewNotebook.UpdatePresentation(notebook?.IsStarred ?? false, notebook?.IsCurrentWorkspace ?? false);
        PreviewCard = new NotebookCard { Notebook = _previewNotebook, Width = 280, Height = 280 };
        _pick = pick;
        _display = notebook?.CoverImagePath;
        _source = notebook?.CoverSourcePath ?? _display;
        _crop = notebook?.CoverCrop ?? new();
        Spacing = 8;
        Children.Add(new TextBlock { Text = "封面（可选）", FontSize = 12 });
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        buttons.Children.Add(_choose); buttons.Children.Add(_adjust); buttons.Children.Add(_clear);
        Children.Add(buttons); Children.Add(_status);
        _choose.Click += async (_, _) =>
        {
            var path = await _pick();
            if (!_closed && path is not null) await StartCropAsync(path, new());
        };
        _adjust.Click += async (_, _) => { if (_source is { } source) await StartCropAsync(source, _crop); };
        _clear.Click += (_, _) => { _source = _display = null; _working = null; _crop = new(); Changed = true; Refresh(); };
        Refresh();
    }

    internal void UpdatePreviewText(string name, string description)
    {
        _previewNotebook.Name = name;
        _previewNotebook.Description = description;
    }

    internal void Attach(ContentDialog dialog)
    {
        _dialog = dialog;
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            if (_busy) { args.Cancel = true; return; }
            if (_editor is null) return;
            args.Cancel = true;
            var deferral = args.GetDeferral();
            try { await ApplyCropAsync(); }
            finally { deferral.Complete(); }
        };
        dialog.Closing += (_, args) =>
        {
            if (_editor is null) return;
            // Esc/取消只撤销当前取景，不提交表单；后台结果通过操作 token 判定是否仍有效。
            args.Cancel = true;
            _operation?.Cancel();
            RestoreForm();
        };
    }

    private void Refresh()
    {
        _previewNotebook.CoverImagePath = _display;
        _adjust.IsEnabled = !_busy && _source is not null && File.Exists(_source);
        _clear.IsEnabled = !_busy && _display is not null;
        _choose.IsEnabled = !_busy;
        _status.Text = _display is null ? "未选择封面" : "正方形封面；调整后点击表单的保存才会生效。";
    }

    private void SetBusy(bool busy)
    {
        if (_busy == busy) return;
        _busy = busy;
        if (_dialog is not null)
        {
            if (busy)
            {
                if (_editor is null) _formPrimaryEnabled = _dialog.IsPrimaryButtonEnabled;
                _dialog.IsPrimaryButtonEnabled = false;
            }
            else _dialog.IsPrimaryButtonEnabled = _editor is not null || _formPrimaryEnabled;
        }
        Refresh();
    }

    private async Task StartCropAsync(string source, NotebookCoverCrop crop)
    {
        if (_busy || _closed || _dialog is null) return;
        using var cancel = new CancellationTokenSource();
        _operation = cancel;
        SetBusy(true);
        // 原图处理期间固定表单输入，取消仍由对话框负责；避免名称冲突改变裁剪页主按钮状态。
        var formContent = _dialog.Content as Control;
        if (formContent is not null) formContent.IsEnabled = false;
        _status.Text = "正在处理图片，可取消表单。";
        var task = NotebookCoverService.PrepareAsync(source, _draft, cancel.Token);
        _pending = task;
        try
        {
            var working = await task;
            if (_closed || cancel.IsCancellationRequested) return;
            _working = working;
            _form = _dialog.Content; _title = _dialog.Title;
            _primary = _dialog.PrimaryButtonText; _close = _dialog.CloseButtonText;
            _editor = new NotebookCoverEditor(working, crop, _previewNotebook, _dialog.XamlRoot.Size.Width, _dialog.XamlRoot.Size.Height);
            _dialog.Title = "调整封面";
            _dialog.PrimaryButtonText = "使用此构图";
            _dialog.CloseButtonText = "返回";
            _dialog.Content = new ScrollViewer { Content = _editor, HorizontalScrollMode = ScrollMode.Disabled,
                MaxHeight = Math.Max(240, _dialog.XamlRoot.Size.Height - 200) };
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { Log.Warning(ex, "Notebook cover import failed"); if (!_closed) _status.Text = "无法读取这张图片，请换一张图片重试。"; }
        finally
        {
            // Refresh 会重置状态文字，错误信息须在之后恢复。
            var message = _status.Text;
            if (formContent is not null) formContent.IsEnabled = true;
            SetBusy(false);
            if (!_closed && _editor is null) _status.Text = message;
            if (ReferenceEquals(_operation, cancel)) _operation = null;
        }
    }

    private async Task ApplyCropAsync()
    {
        if (_working is not { } working || _editor is not { } editor) return;
        using var cancel = new CancellationTokenSource();
        _operation = cancel;
        var crop = editor.Crop;
        SetBusy(true);
        var task = NotebookCoverService.RenderAsync(working, crop, _draft, cancel.Token);
        _pending = task;
        try
        {
            var display = await task;
            if (_closed || cancel.IsCancellationRequested || _editor != editor) return;
            _source = working.Path; _display = display; _crop = crop;
            Changed = true;
            RestoreForm();
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            Log.Warning(ex, "Notebook cover crop failed");
            if (!_closed && _editor == editor) editor.Children.Add(new TextBlock { Text = "生成封面失败，请重试或返回。", TextWrapping = TextWrapping.Wrap });
        }
        finally { SetBusy(false); if (ReferenceEquals(_operation, cancel)) _operation = null; }
    }

    private void RestoreForm()
    {
        if (_dialog is null || _editor is null) return;
        _editor = null;
        _dialog.Content = _form;
        _dialog.Title = _title;
        _dialog.PrimaryButtonText = _primary;
        _dialog.CloseButtonText = _close;
        if (!_busy) _dialog.IsPrimaryButtonEnabled = _formPrimaryEnabled;
        Refresh();
    }

    internal async Task<NotebookCoverService.Files?> InstallAsync(string id)
    {
        if (!Changed || _display is null || _source is null) return null;
        return await NotebookCoverService.InstallAsync(id, _display, _source, _crop, CancellationToken.None);
    }

    public void Dispose()
    {
        _closed = true;
        _operation?.Cancel();
        // 关闭表单时解码可能尚未退出，等待操作结束后再删除本次临时文件。
        _ = CleanupAsync();
    }

    private async Task CleanupAsync()
    {
        try { await _pending; } catch { }
        _previewNotebook.CoverImagePath = null;
        _draft.Dispose();
    }
}
