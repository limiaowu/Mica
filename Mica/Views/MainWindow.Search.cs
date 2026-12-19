using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;

namespace Mica;

// 原生查找面板叠在正文顶部居中，最大宽度固定；展开替换不会挤动文档。
public sealed partial class MainWindow
{
    private void OpenSearch(bool replace)
    {
        if (!InEditorView || EditorTabs.SelectedItem is null) return;
        SearchPanel.Visibility = Visibility.Visible;
        SetReplaceExpanded(replace);
        SendSearch("query");
        SearchTextBox.Focus(FocusState.Programmatic);
        SearchTextBox.SelectAll();
    }

    private void OnSearchHostSizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (SearchPanel is not null) SearchPanel.Width = Math.Max(0, Math.Min(680, e.NewSize.Width - 24));
    }

    private void SetReplaceExpanded(bool expanded)
    {
        SearchReplaceToggle.IsChecked = expanded;
        ReplacePanel.Visibility = expanded ? Visibility.Visible : Visibility.Collapsed;
        SearchReplaceChevron.Glyph = expanded ? "\uE70D" : "\uE76C";
    }

    private void OnToggleReplace(object sender, RoutedEventArgs e) => SetReplaceExpanded(SearchReplaceToggle.IsChecked == true);

    private void SendSearch(string action)
    {
        if (!InEditorView) return;
        _ipcRouter.SendNotification("editor.search", new {
            action, query = SearchTextBox.Text, replacement = ReplaceTextBox.Text,
            caseSensitive = SearchCase.IsChecked == true,
        });
    }

    private void OnOpenFind(object sender, RoutedEventArgs e) => OpenSearch(false);
    private void OnOpenReplace(object sender, RoutedEventArgs e) => OpenSearch(true);
    private void OnSearchChanged(object sender, TextChangedEventArgs e)
    {
        if (SearchPanel?.Visibility == Visibility.Visible) SendSearch("query");
    }
    private void OnSearchCaseChanged(object sender, RoutedEventArgs e) => SendSearch("query");
    private void OnSearchAction(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string action }) SendSearch(action);
    }
    private void OnCloseSearch(object sender, RoutedEventArgs e)
    {
        SearchPanel.Visibility = Visibility.Collapsed;
        SendSearch("close");
        EditorHost.Focus(FocusState.Programmatic);
    }
    private void OnSearchKeyDown(object sender, KeyRoutedEventArgs e)
    {
        bool shift = (Microsoft.UI.Input.InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift)
            & Windows.UI.Core.CoreVirtualKeyStates.Down) != 0;
        bool control = (Microsoft.UI.Input.InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control)
            & Windows.UI.Core.CoreVirtualKeyStates.Down) != 0;
        if (control && (e.Key == VirtualKey.F || e.Key == VirtualKey.H)) {
            OpenSearch(e.Key == VirtualKey.H); e.Handled = true; return;
        }
        if (e.Key == VirtualKey.F3) { SendSearch(shift ? "previous" : "next"); e.Handled = true; }
        if (e.Key == VirtualKey.Escape) { OnCloseSearch(sender, e); e.Handled = true; }
        if (e.Key == VirtualKey.Enter) {
            SendSearch(ReferenceEquals(sender, ReplaceTextBox) ? "replace" : shift ? "previous" : "next");
            e.Handled = true;
        }
    }
}
