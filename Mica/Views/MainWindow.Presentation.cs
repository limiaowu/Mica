using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Serilog;

namespace Mica;

public sealed partial class MainWindow
{
    private Views.PresentationWindow? _presentationWindow;
    private bool _startingPresentation;
    private bool _presentationOwnerClosed;
    private bool _presentationCloseHooked;

    private async void OnStartPresentation(object sender, RoutedEventArgs e)
    {
        if (!InEditorView || !_webReady || _startingPresentation) return;
        if (_presentationWindow is not null) { _presentationWindow.Activate(); return; }
        if (EditorTabs.SelectedItem is not TabViewItem { Tag: string path }) return;
        if (!_presentationCloseHooked)
        {
            _presentationCloseHooked = true;
            Closed += (_, _) => { _presentationOwnerClosed = true; _presentationWindow?.Close(); };
        }
        var version = _tabLoadVersion;
        _startingPresentation = true;
        try
        {
            var snapshot = await _ipcRouter.SendRequestAsync("editor.presentationSnapshot", new { path }, 60000);
            // 异步快照返回时仍须是发起时的文档，不能把旧标签当作当前笔记演示。
            if (_presentationOwnerClosed || version != _tabLoadVersion ||
                EditorTabs.SelectedItem is not TabViewItem { Tag: string current } || current != path) return;
            if (snapshot is null) throw new InvalidOperationException("未收到演示文档。");
            var window = new Views.PresentationWindow(snapshot.Value.Clone(), _appWindow, EditorHost.CoreEnvironment);
            _presentationWindow = window;
            window.Closed += (_, _) =>
            {
                if (_presentationWindow == window) _presentationWindow = null;
                if (!_presentationOwnerClosed) { Activate(); EditorHost.FocusEditor(); }
            };
            window.ShowFullScreen();
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "启动演示失败");
            if (!_presentationOwnerClosed)
            {
                var dialog = new ContentDialog { Title = "无法开始演示", Content = ex.Message, CloseButtonText = "知道了", XamlRoot = Content.XamlRoot };
                await dialog.ShowAsync();
            }
        }
        finally { _startingPresentation = false; }
    }
}
