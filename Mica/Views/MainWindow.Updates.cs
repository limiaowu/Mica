using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Services;
using Serilog;

namespace Mica;

public sealed partial class MainWindow
{
    private readonly UpdateService _updates = new();
    private readonly DispatcherTimer _updateTimer = new() { Interval = TimeSpan.FromHours(12) };
    private CancellationTokenSource? _updateOperation;
    private bool _updateAfterClose;
    private bool _initialUpdateCheck;
    private bool _downloadingUpdate;

    private void InitializeUpdates()
    {
        _ = Task.Run(UpdateService.CleanupInstalledPackages);
        SettingsView.CheckUpdateRequested += () => _ = CheckForUpdatesAsync(false);
        SettingsView.DownloadUpdateRequested += () => _ = DownloadUpdateAsync();
        SettingsView.InstallUpdateRequested += () => _ = ConfirmUpdateAsync();
        SettingsView.CancelUpdateRequested += () => _updateOperation?.Cancel();
        _updateTimer.Tick += (_, _) => { if (_settings.CheckForUpdates) _ = CheckForUpdatesAsync(true); };
        _updateTimer.Start();
        ((FrameworkElement)Content).Loaded += (_, _) =>
        {
            if (_initialUpdateCheck) return;
            _initialUpdateCheck = true;
            if (_settings.CheckForUpdates) _ = CheckForUpdatesAsync(true);
        };
        Closed += (_, _) => { Program.Exiting = true; _updateTimer.Stop(); _updateOperation?.Cancel(); };
    }

    private void UpdateStatus(string message, bool busy = false, double progress = 0,
        InfoBarSeverity severity = InfoBarSeverity.Informational)
    {
        var canDownload = ShellIntegrationService.IsInstalled && _updates.Release?.Download is not null && _updates.Installer is null;
        var canInstall = _updates.Installer is not null;
        SettingsView.SetUpdateStatus(message, busy, canDownload, canInstall, progress);
        // 主界面和设置页共享同一状态，即使留在编辑器也能看到进度和失败原因。
        UpdateIndicator.Visibility = _updates.Release is not null ? Visibility.Visible : Visibility.Collapsed;
        VaultSwitcher.Margin = new Thickness(12, 0, _updates.Release is not null ? 92 : 52, 0);
        ToolTipService.SetToolTip(UpdateIndicator, message);
        MainUpdateMessage.Text = message;
        UpdateAvailableBar.Severity = severity;
        MainUpdateProgress.Visibility = busy && _downloadingUpdate ? Visibility.Visible : Visibility.Collapsed;
        MainUpdateProgress.IsIndeterminate = progress <= 0;
        MainUpdateProgress.Value = progress;
        MainDownloadUpdate.Visibility = canDownload && !busy ? Visibility.Visible : Visibility.Collapsed;
        MainInstallUpdate.Visibility = canInstall && !busy ? Visibility.Visible : Visibility.Collapsed;
        MainCancelUpdate.Visibility = busy && _downloadingUpdate ? Visibility.Visible : Visibility.Collapsed;
    }

    private void OnShowUpdateStatus(object sender, RoutedEventArgs e) => UpdateAvailableBar.IsOpen = true;
    private void OnUpdateSettings(object sender, RoutedEventArgs e) => NavigateTo(new ViewState(ViewKind.Settings, null));
    private void OnMainDownloadUpdate(object sender, RoutedEventArgs e) => _ = DownloadUpdateAsync();
    private void OnMainInstallUpdate(object sender, RoutedEventArgs e) => _ = ConfirmUpdateAsync();
    private void OnMainCancelUpdate(object sender, RoutedEventArgs e) => _updateOperation?.Cancel();

    private async Task CheckForUpdatesAsync(bool automatic)
    {
        if (_updateOperation is not null || _closingDocuments) return;
        using var operation = new CancellationTokenSource();
        _updateOperation = operation;
        var download = false;
        try
        {
            UpdateStatus("正在检查更新…", true);
            await _updates.CheckAsync(operation.Token);
            if (_updates.Release is not { } release)
            {
                UpdateAvailableBar.IsOpen = false;
                UpdateStatus("当前没有更高版本的稳定版。");
                return;
            }
            var message = _updates.Installer is not null ? $"Mica {release.Version.ToString(3)} 已下载，等待你确认退出并更新。"
                : $"发现 Mica {release.Version.ToString(3)}。";
            if (!ShellIntegrationService.IsInstalled || release.Download is null) message += "请在发布页面下载新版。";
            UpdateAvailableBar.IsOpen = true;
            UpdateStatus(message);
            download = automatic && _settings.CheckForUpdates && _settings.DownloadUpdatesAutomatically &&
                ShellIntegrationService.IsInstalled && release.Download is not null && _updates.Installer is null;
        }
        catch (OperationCanceledException) { UpdateStatus("检查已取消或超时，可稍后重试。"); }
        catch (Exception ex)
        {
            Log.Warning(ex, "更新检查失败");
            UpdateStatus("检查失败：" + ex.Message, severity: InfoBarSeverity.Warning);
        }
        finally { _updateOperation = null; }
        if (download) await DownloadUpdateAsync();
    }

    private async Task DownloadUpdateAsync()
    {
        if (_updateOperation is not null || _closingDocuments) return;
        using var operation = new CancellationTokenSource(TimeSpan.FromMinutes(30));
        _updateOperation = operation;
        _downloadingUpdate = true;
        UpdateAvailableBar.IsOpen = true;
        try
        {
            UpdateStatus("正在下载更新…", true);
            await _updates.DownloadAsync(new Progress<double>(value =>
            {
                if (_updateOperation == operation && _updates.Installer is null)
                    UpdateStatus($"正在下载更新… {value:F0}%", true, value);
            }), operation.Token);
            UpdateStatus("更新已下载，等待你确认退出并更新。", severity: InfoBarSeverity.Success);
            UpdateAvailableBar.IsOpen = true;
        }
        catch (OperationCanceledException) { UpdateStatus("下载已取消或超时，可以重新下载。"); }
        catch (Exception ex) { Log.Warning(ex, "更新下载失败"); UpdateStatus("下载失败：" + ex.Message, severity: InfoBarSeverity.Warning); }
        finally { _updateOperation = null; _downloadingUpdate = false; }
    }

    private async Task ConfirmUpdateAsync()
    {
        if (_documentOperation || _conflictWindow is not null) return;
        _documentOperation = true;
        try { await ConfirmUpdateCoreAsync(); }
        finally { _documentOperation = false; _ = DrainShellRequestsAsync(); }
    }

    private async Task ConfirmUpdateCoreAsync()
    {
        if (_updates.Installer is null || _closingDocuments || _updateAfterClose) return;
        if (!_webReady || _pendingDocumentLoads > 0 || _openingShellRequest || _conflictDialogOpen)
        {
            await ShowMessageAsync("暂缓更新", "请等待文档加载结束，并先完成当前文件操作。");
            return;
        }
        var confirmed = false;
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8,
            HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 24, 0, 0) };
        var install = new Button { Content = "退出并更新", Width = 128 };
        var later = new Button { Content = "稍后更新", Width = 128,
            Style = (Style)Application.Current.Resources["AccentButtonStyle"] };
        actions.Children.Add(install);
        actions.Children.Add(later);
        var body = new StackPanel();
        body.Children.Add(new TextBlock { Text = "将先保存当前内容并处理草稿，再自动安装到原目录。安装完成后会重新启动 Mica，无需再次选择安装选项。",
            TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.None });
        body.Children.Add(actions);
        var dialog = new ContentDialog
        {
            Title = "退出并更新 Mica？",
            Content = body,
            XamlRoot = Content.XamlRoot
        };
        install.Click += (_, _) => { confirmed = true; dialog.Hide(); };
        later.Click += (_, _) => dialog.Hide();
        dialog.Opened += (_, _) => later.Focus(FocusState.Programmatic);
        await dialog.ShowAsync();
        if (!confirmed) return;
        _updateAfterClose = true;
        await RequestWindowCloseAsync();
    }
}
