using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Mica.IPC.Handlers;
using Windows.Foundation;

namespace Mica;

public sealed partial class MainWindow
{
    private Flyout? _codeLanguageFlyout;

    private void ShowCodeLanguageMenu(CodeLanguageMenuHandler.MenuInfo info)
    {
        if (!InEditorView) return;
        _codeLanguageFlyout?.Hide();
        // 原生弹层不占文档高度，允许越过窗口边界，屏幕避让由系统负责。
        var flyout = new Flyout { ShouldConstrainToRootBounds = false, Placement = FlyoutPlacementMode.BottomEdgeAlignedLeft };
        _codeLanguageFlyout = flyout;
        var search = new TextBox { PlaceholderText = "搜索语言" };
        // 搜索前后保持同一高度，避免结果变少触发 Popup 从上方重新翻到下方。
        var list = new ListView { Height = 280, IsItemClickEnabled = true,
            SelectionMode = ListViewSelectionMode.Single, DisplayMemberPath = "Name" };
        var panel = new StackPanel { Width = 260, Spacing = 8 };
        panel.Children.Add(search);
        panel.Children.Add(list);
        void Filter()
        {
            var query = search.Text.Trim();
            var matches = info.Languages.Where(language => language.Name.Contains(query, StringComparison.OrdinalIgnoreCase)
                || language.Aliases.Any(alias => alias.Equals(query, StringComparison.OrdinalIgnoreCase))).ToArray();
            list.ItemsSource = matches;
            list.SelectedItem = matches.FirstOrDefault(language => language.Value.Equals(info.Current, StringComparison.OrdinalIgnoreCase)
                || language.Aliases.Any(alias => alias.Equals(info.Current, StringComparison.OrdinalIgnoreCase)));
        }
        bool chosen = false;
        void Choose(CodeLanguageMenuHandler.LanguageChoice language)
        {
            chosen = true;
            _ipcRouter.SendNotification("editor.codeLanguage", new { id = info.Id, language = language.Value });
            flyout.Hide();
        }
        search.TextChanged += (_, _) => Filter();
        search.KeyDown += (_, e) => {
            if (e.Key == Windows.System.VirtualKey.Down) { list.Focus(FocusState.Keyboard); e.Handled = true; }
            if (e.Key == Windows.System.VirtualKey.Enter && list.Items.Count > 0) {
                Choose((CodeLanguageMenuHandler.LanguageChoice)(list.SelectedItem ?? list.Items[0]));
                e.Handled = true;
            }
        };
        list.ItemClick += (_, e) => Choose((CodeLanguageMenuHandler.LanguageChoice)e.ClickedItem);
        flyout.Opened += (_, _) => search.Focus(FocusState.Programmatic);
        flyout.Closed += (_, _) => {
            if (!chosen) _ipcRouter.SendNotification("editor.codeLanguage", new { id = info.Id, language = (string?)null });
            if (_codeLanguageFlyout == flyout) _codeLanguageFlyout = null;
        };
        Filter();
        flyout.Content = panel;
        flyout.ShowAt(EditorHost, new FlyoutShowOptions { Position = new Point(info.X, info.Y), ShowMode = FlyoutShowMode.Standard });
    }
}
