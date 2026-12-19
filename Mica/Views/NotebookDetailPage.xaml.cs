using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.ApplicationModel.DataTransfer;
using Mica.Models;
using Mica.Services;

namespace Mica.Views;

// 笔记本详情页。2026-06 从 MainWindow 拆为独立 UserControl。
// 本控件自管：填充封面/名称/简介/统计、移除封面、编辑后刷新。
// 「跨页」操作（打开笔记本/编辑信息对话框/在资源管理器显示/删除）经事件/回调交回 MainWindow。
public sealed partial class NotebookDetailPage : UserControl
{
    private readonly SettingsService _settings;
    private CancellationTokenSource? _infoCancellation;
    private readonly NotebookActivityService _activity;

    // x:Bind 的封面绑定解析到这个字段（Show 时 Bindings.Update 刷新）。
    private Notebook? _detailNotebook;
    public Action<Notebook>? ExportRequested;
    private void OnDetailExport(object sender, RoutedEventArgs e) { if (_detailNotebook is { } nb) ExportRequested?.Invoke(nb); }

    public event Action<Notebook>? ActivateRequested;    // 打开笔记本
    public Func<Notebook, Task>? EditRequested;          // 编辑信息对话框（MainWindow 弹，返回后本页刷新）
    public Action<string>? RevealRequested;              // 在资源管理器中显示
    public Action<Notebook>? MaintenanceRequested;       // 图片维护（打开维护覆盖页）
    public Func<IList<Notebook>, Task>? DeleteRequested; // 删除

    public NotebookDetailPage()
    {
        _settings = App.Services.GetRequiredService<SettingsService>();
        _activity = App.Services.GetRequiredService<NotebookActivityService>();
        InitializeComponent();
        _settings.NavigationEntriesChanged += () => DispatcherQueue.TryEnqueue(UpdateStatus);
        App.Services.GetRequiredService<FileService>().FolderChanged += (_, _) => DispatcherQueue.TryEnqueue(UpdateStatus);
        RegisterPropertyChangedCallback(VisibilityProperty, (_, _) => { if (Visibility != Visibility.Visible) _infoCancellation?.Cancel(); });
        Unloaded += (_, _) => _infoCancellation?.Cancel();
    }

    // 显示某笔记本详情：填充所有字段 + 统计。
    public void Show(Notebook nb) => FillNotebook(nb, false);

    private void FillNotebook(Notebook nb, bool force)
    {
        _infoCancellation?.Cancel(); _infoCancellation?.Dispose();
        _infoCancellation = new CancellationTokenSource();
        _detailNotebook = nb;
        Bindings.Update(); // 刷新 x:Bind 封面绑定

        DetailInitial.Text = nb.Initial;
        DetailName.Text = nb.Name;
        DetailCreated.Text = nb.CreatedText;
        DetailDescription.Text = nb.HasDescription ? nb.Description : "暂无简介";
        DetailPath.Text = nb.Path;
        ToolTipService.SetToolTip(DetailPath, nb.Path);
        ActivityCalendar.Show(_activity, nb.Id);

        DetailNoteCount.Text = DetailFolderCount.Text = DetailNoteBytes.Text = DetailAttachmentBytes.Text = DetailModified.Text = "—";
        NoteShare.Value = AttachmentShare.Value = 0;
        ToolTipService.SetToolTip(DetailRefreshButton, "正在后台读取文件属性");
        DetailLastOpened.Text = nb.LastOpened == default
            ? "从未打开" : nb.LastOpened.LocalDateTime.ToString("yyyy-MM-dd HH:mm");
        UpdateStatus();
        _ = RefreshInfoAsync(nb, nb.Path, force, _infoCancellation.Token);
    }

    private async Task RefreshInfoAsync(Notebook notebook, string path, bool force, CancellationToken ct)
    {
        try
        {
            var info = await NotebookInfoService.GetAsync(path, force, ct);
            if (ct.IsCancellationRequested || _detailNotebook != notebook || notebook.Path != path) return;
            notebook.UpdateStatistics(info.Notes, info.Available, info.Partial);
            DetailNoteCount.Text = info.Available ? info.Notes.ToString() : "—";
            DetailFolderCount.Text = info.Available ? info.Folders.ToString() : "—";
            DetailNoteBytes.Text = info.Available ? NotebookInfoService.SizeText(info.NoteBytes) : "—";
            DetailAttachmentBytes.Text = info.Available ? NotebookInfoService.SizeText(info.AttachmentBytes) : "—";
            DetailModified.Text = info.LastModified?.LocalDateTime.ToString("yyyy-MM-dd HH:mm") ?? "—";
            var total = (double)info.NoteBytes + info.AttachmentBytes;
            NoteShare.Value = total > 0 ? info.NoteBytes / total * 100 : 0;
            AttachmentShare.Value = total > 0 ? info.AttachmentBytes / total * 100 : 0;
            var status = !info.Available ? "路径不可用，无法读取文件信息。" : info.Partial ? "部分目录无法读取，仅统计可读取部分。" : "文件信息已更新。";
            ToolTipService.SetToolTip(DetailRefreshButton, $"刷新文件信息\n上次刷新：{info.ScannedAt.LocalDateTime:yyyy-MM-dd HH:mm:ss}\n{status}");
            NoteInfoHint.Text = $"{info.Notes} 篇 Markdown，{NoteShare.Value:F1}% 的已统计文件大小。\n不含隐藏目录、符号链接与附件。";
            AttachmentInfoHint.Text = $"{AttachmentShare.Value:F1}% 的已统计文件大小。\n包含附件、其他可见文件及 .mica/assets，不含内部配置。";
            UpdateStatus();
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { Serilog.Log.Warning(ex, "Notebook detail scan failed"); if (!ct.IsCancellationRequested && _detailNotebook == notebook) ToolTipService.SetToolTip(DetailRefreshButton, "无法读取文件信息，请稍后刷新。"); }
    }

    private void UpdateStatus()
    {
        if (_detailNotebook is not { } notebook) return;
        var folder = App.Services.GetRequiredService<FileService>().CurrentFolder;
        notebook.UpdatePresentation(_settings.IsStarred(notebook.Path), folder is not null &&
            string.Equals(Path.TrimEndingDirectorySeparator(folder), Path.TrimEndingDirectorySeparator(notebook.Path), StringComparison.OrdinalIgnoreCase));
        DetailStatus.Text = notebook.StateText;
        ToolTipService.SetToolTip(DetailStatus, notebook.StateText);
        DetailAvailability.IsOpen = notebook.PathAvailable == false;
        DetailOpenButton.IsEnabled = notebook.PathAvailable != false;
    }

    private void OnDetailRefresh(object sender, RoutedEventArgs e) { if (_detailNotebook is { } notebook) FillNotebook(notebook, true); }

    private void DetailViewport_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (SummaryGrid is null || DetailBody is null) return;
        // 只读取外层视口，给滚动条留固定余量；不让内容的期望宽度反过来驱动布局。
        var width = Math.Max(0, Math.Min(1120, e.NewSize.Width - 88));
        DetailBody.Width = width;
        var wide = width >= 840;
        var coverSize = wide ? 420 : Math.Min(width, 360);
        SummaryGrid.ColumnDefinitions[0].Width = wide ? new GridLength(coverSize) : new GridLength(1, GridUnitType.Star);
        SummaryGrid.ColumnDefinitions[1].Width = wide ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
        DetailSummary.Height = wide ? coverSize : double.NaN;
        Grid.SetColumn(DetailSummary, wide ? 1 : 0); Grid.SetRow(DetailSummary, wide ? 0 : 1);
        DetailCover.Width = DetailCover.Height = coverSize;
        DetailCover.HorizontalAlignment = wide ? HorizontalAlignment.Left : HorizontalAlignment.Center;
        var compactActions = (wide ? width - DetailCover.Width - 28 : width) < 360;
        Grid.SetColumnSpan(DetailOpenButton, compactActions ? 2 : 1);
        Grid.SetRow(DetailEditButton, compactActions ? 1 : 0); Grid.SetColumn(DetailEditButton, compactActions ? 0 : 1);
        Grid.SetRow(DetailMoreButton, compactActions ? 1 : 0); Grid.SetColumn(DetailMoreButton, compactActions ? 1 : 2);
        DetailActions.ColumnDefinitions[2].Width = compactActions ? new GridLength(0) : GridLength.Auto;
        var columns = width >= 720 ? 3 : width >= 480 ? 2 : 1;
        var groups = new FrameworkElement[] { FactNotes, FactAttachments, FactModified };
        for (var i = 0; i < groups.Length; i++) { Grid.SetRow(groups[i], i / columns); Grid.SetColumn(groups[i], i % columns); groups[i].Margin = new Thickness(0, i >= columns ? 12 : 0, 0, 0); }
        for (var i = 0; i < 3; i++) FactsGrid.ColumnDefinitions[i].Width = i < columns ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
    }

    private void DetailMore_Opening(object sender, object e)
    {
        if (_detailNotebook is not { } nb) return;
        var starred = _settings.IsStarred(nb.Path);
        DetailStarItem.Text = starred ? "取消星标" : "添加星标";
        DetailStarItem.Icon = Mica.Controls.FileIcons.Create(starred ? "starFilled" : "star");
        DetailRemoveCoverItem.IsEnabled = nb.HasCover;
    }

    private void OnDetailStar(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is { } nb) _settings.ToggleStarred(nb.Path, isDirectory: true);
    }

    private void OnDetailCopyPath(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is not { } nb) return;
        var data = new DataPackage();
        data.SetText(nb.Path);
        Clipboard.SetContent(data);
    }

    private async void OnDetailEdit(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is { } nb && EditRequested is not null)
        {
            await EditRequested(nb);
            Show(nb); // 编辑信息后刷新本页
        }
    }

    private async void OnDetailRemoveCover(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is not { } nb) return;
        var oldCover = nb.CoverImagePath; var oldSource = nb.CoverSourcePath; var oldCrop = nb.CoverCrop;
        nb.CoverImagePath = null; nb.CoverSourcePath = null; nb.CoverCrop = null;
        if (_settings.TrySave()) NotebookCoverService.Cleanup([oldCover, oldSource], _settings.Notebooks);
        else
        {
            nb.CoverImagePath = oldCover; nb.CoverSourcePath = oldSource; nb.CoverCrop = oldCrop;
            await new Mica.Controls.CompactContentDialog { XamlRoot = XamlRoot, Title = "保存失败", Content = "无法保存设置，原封面已保留。", CloseButtonText = "知道了" }.ShowAsync();
        }
        Show(nb);
    }

    private void OnDetailReveal(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is { } nb) RevealRequested?.Invoke(nb.Path);
    }

    private void OnDetailMaintenance(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is { } nb) MaintenanceRequested?.Invoke(nb);
    }

    private void OnDetailOpenWorkspace(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is { } nb) ActivateRequested?.Invoke(nb);
    }

    private void OnDetailDelete(object sender, RoutedEventArgs e)
    {
        if (_detailNotebook is { } nb && DeleteRequested is not null) _ = DeleteRequested([nb]);
    }
}
