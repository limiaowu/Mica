using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Services;

namespace Mica.Views;

public sealed partial class SettingsPage
{
    public event Action? CheckUpdateRequested;
    public event Action? DownloadUpdateRequested;
    public event Action? InstallUpdateRequested;
    public event Action? CancelUpdateRequested;

    private void SettingsCheckUpdates_Toggled(object sender, RoutedEventArgs e)
    {
        if (_loadingSettings) return;
        _settings.CheckForUpdates = SettingsCheckUpdates.IsOn;
    }
    private void SettingsAutoDownload_Toggled(object sender, RoutedEventArgs e)
    {
        if (_loadingSettings) return;
        _settings.DownloadUpdatesAutomatically = SettingsAutoDownload.IsOn;
    }
    private void OnCheckUpdate(object sender, RoutedEventArgs e) => CheckUpdateRequested?.Invoke();
    private void OnDownloadUpdate(object sender, RoutedEventArgs e) => DownloadUpdateRequested?.Invoke();
    private void OnInstallUpdate(object sender, RoutedEventArgs e) => InstallUpdateRequested?.Invoke();
    private void OnCancelUpdate(object sender, RoutedEventArgs e) => CancelUpdateRequested?.Invoke();

    public void SetUpdateStatus(string message, bool busy, bool canDownload, bool canInstall, double progress = 0)
    {
        UpdateStatus.Text = message;
        CheckUpdateButton.IsEnabled = !busy;
        DownloadUpdateButton.Visibility = canDownload ? Visibility.Visible : Visibility.Collapsed;
        DownloadUpdateButton.IsEnabled = !busy;
        InstallUpdateButton.Visibility = canInstall ? Visibility.Visible : Visibility.Collapsed;
        InstallUpdateButton.IsEnabled = !busy;
        CancelUpdateButton.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        UpdateProgress.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        UpdateProgress.IsIndeterminate = progress <= 0;
        UpdateProgress.Value = progress;
    }

    private async void OnDefaultApps(object sender, RoutedEventArgs e)
    {
        try
        {
            if (!ShellIntegrationService.IsInstalled) return;
            var options = ShellIntegrationService.Options.Split(',', StringSplitOptions.RemoveEmptyEntries).ToHashSet();
            if (options.Add("associate")) ShellIntegrationService.Configure(string.Join(',', options));
            ReloadSystemSettings();
            // Windows 11 支持直达已注册应用，系统仍保留最终选择权。
            var target = OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)
                ? "ms-settings:defaultapps?registeredAppUser=Mica" : "ms-settings:defaultapps";
            if (!await Windows.System.Launcher.LaunchUriAsync(new Uri(target)))
                throw new InvalidOperationException("无法打开默认应用设置，请在 Windows 设置中选择 Mica。");
        }
        catch (Exception ex) { await ShowSystemErrorAsync(ex); }
    }

    private void LoadSystemSettings()
    {
        SettingsCheckUpdates.IsOn = _settings.CheckForUpdates;
        SettingsAutoDownload.IsOn = _settings.DownloadUpdatesAutomatically;
        SettingsAutoDownload.IsEnabled = ShellIntegrationService.IsInstalled;
        VersionText.Text = $"Mica {AppPaths.VersionText} · {(ShellIntegrationService.IsInstalled ? "安装版" : "免安装版")}";
        foreach (var control in new Control[] { ShellAssociate, ShellFileMenu, ShellFolderMenu, ShellNewMarkdown, DefaultAppButton })
            control.IsEnabled = ShellIntegrationService.IsInstalled;
        var options = ShellIntegrationService.Options.Split(',').ToHashSet();
        ShellAssociate.IsOn = options.Contains("associate");
        ShellFileMenu.IsOn = options.Contains("filemenu");
        ShellFolderMenu.IsOn = options.Contains("foldermenu");
        ShellNewMarkdown.IsOn = options.Contains("newmd");
        ShellStatus.Text = ShellIntegrationService.IsInstalled
            ? "修改即时生效。Windows 11 右键项位于“显示更多选项”；已有的 Markdown 新建模板会保留。"
            : "免安装版不注册系统菜单。如需使用以上功能，请安装 Mica。";
    }

    private async void ShellOption_Toggled(object sender, RoutedEventArgs e)
    {
        if (_loadingSettings || !ShellIntegrationService.IsInstalled) return;
        try
        {
            // 关闭打开方式时也关闭依赖它的新建项；开启新建项则补齐打开方式。
            if (ReferenceEquals(sender, ShellAssociate) && !ShellAssociate.IsOn)
            {
                _loadingSettings = true;
                ShellNewMarkdown.IsOn = false;
                _loadingSettings = false;
            }
            var choices = new List<string>();
            if (ShellIntegrationService.Options.Split(',').Contains("desktopicon")) choices.Add("desktopicon");
            if (ShellAssociate.IsOn || ShellNewMarkdown.IsOn) choices.Add("associate");
            if (ShellFileMenu.IsOn) choices.Add("filemenu");
            if (ShellFolderMenu.IsOn) choices.Add("foldermenu");
            if (ShellNewMarkdown.IsOn) choices.Add("newmd");
            ShellIntegrationService.Configure(string.Join(',', choices));
            ReloadSystemSettings();
        }
        catch (Exception ex)
        {
            ReloadSystemSettings();
            await ShowSystemErrorAsync(ex);
        }
    }

    private void ReloadSystemSettings()
    {
        _loadingSettings = true;
        try { LoadSystemSettings(); }
        finally { _loadingSettings = false; }
    }

    private async Task ShowSystemErrorAsync(Exception ex) =>
        await new ContentDialog { Title = "系统集成失败", Content = ex.Message, CloseButtonText = "确定", XamlRoot = XamlRoot }.ShowAsync();
}
