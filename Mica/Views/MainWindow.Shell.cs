using Microsoft.UI.Windowing;
using Mica.Services;
using Serilog;

namespace Mica;

public sealed partial class MainWindow
{
    private readonly Queue<string[]> _shellRequests = new();
    private bool _openingShellRequest;
    private bool _openingShellDocument;

    private async Task RestoreThenOpenShellAsync(List<string> files, string? active)
    {
        _openingShellRequest = true;
        try { await RestoreTabsAsync(files, active); }
        finally { _openingShellRequest = false; }
        await DrainShellRequestsAsync();
    }

    internal void EnqueueShellRequest(string[] arguments)
    {
        _shellRequests.Enqueue(arguments);
        UpdateEditorChrome();
        // 外部打开只唤醒最小化窗口；Restore 也会取消最大化，不能每次无条件调用。
        if (_appWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter)
            presenter.Restore();
        Activate();
        _ = DrainShellRequestsAsync();
    }

    private async Task DrainShellRequestsAsync()
    {
        if (!_webReady || _openingShellRequest || _closingDocuments || _documentOperation) return;
        _openingShellRequest = true;
        try
        {
            while (_shellRequests.TryDequeue(out var args))
            {
                try
                {
                    var folder = args.Length == 2 && args[0] == "--workspace" ? args[1]
                        : args.Length == 1 && Directory.Exists(args[0]) ? args[0] : null;
                    if (folder is not null)
                    {
                        if (!Directory.Exists(folder)) throw new DirectoryNotFoundException("文件夹不存在：" + folder);
                        OpenWorkspaceFolder(Path.GetFullPath(folder));
                    }
                    else
                    {
                        var files = args.Where(p => p != "--open" && File.Exists(p) &&
                            p.EndsWith(".md", StringComparison.OrdinalIgnoreCase)).Select(Path.GetFullPath).ToList();
                        if (files.Count == 0) continue;
                        _openingShellDocument = true;
                        UpdateEditorChrome();
                        await OpenMarkdownFilesAsync(files);
                        // 文档优先；已有工作区不因外部打开而被替换。
                        if (_fileService.CurrentFolder is null)
                            OpenWorkspaceFolder(Path.GetDirectoryName(files[^1])!);
                    }
                }
                catch (Exception ex)
                {
                    Log.Warning(ex, "无法处理资源管理器打开请求");
                    await ShowMessageAsync("无法打开", ex.Message);
                }
            }
        }
        finally
        {
            _openingShellRequest = false;
            _openingShellDocument = false;
            UpdateEditorChrome();
        }
    }
}
