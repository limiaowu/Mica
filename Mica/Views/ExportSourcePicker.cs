using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Services;

namespace Mica.Views;

// 单树选择 Mica 内的来源；勾选状态独立于 TreeView 的焦点行。
public sealed class ExportSourcePicker : UserControl
{
    private readonly TreeView _tree = new() { SelectionMode = TreeViewSelectionMode.None, CanDragItems = false, CanReorderItems = false };
    private readonly ObservableCollection<string> _selected;
    private readonly List<(string Path, ExportSourceEntry Check)> _checks = [];
    private bool _syncing;
    private readonly HashSet<string> _notebooks;
    public event Action? Changed;

    public ExportSourcePicker(SettingsService settings, IEnumerable<string> knownPaths, ObservableCollection<string> selected)
    {
        _selected = selected;
        _notebooks = settings.Notebooks.Select(n => Path.GetFullPath(n.Path)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        // RootNodes 的数据上下文是 TreeViewNode，必须显式呈现 Content。
        _tree.ItemTemplate = (DataTemplate)Microsoft.UI.Xaml.Markup.XamlReader.Load("""
            <DataTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:controls="using:Mica.Controls">
              <CheckBox IsChecked="{Binding Content.IsChecked, Mode=TwoWay}" MinWidth="0" HorizontalAlignment="Stretch" HorizontalContentAlignment="Stretch" ToolTipService.ToolTip="{Binding Content.Path}">
                <Grid ColumnSpacing="8">
                  <Grid.ColumnDefinitions><ColumnDefinition Width="Auto"/><ColumnDefinition Width="*"/></Grid.ColumnDefinitions>
                  <PathIcon controls:FileIcons.Name="{Binding Content.IconName}" Width="16" Height="16" Visibility="{Binding Content.CustomVisibility}"/>
                  <FontIcon Glyph="&#xE8B7;" FontSize="16" Visibility="{Binding Content.FolderVisibility}"/>
                  <TextBlock Grid.Column="1" Text="{Binding Content.Name}" TextWrapping="Wrap" VerticalAlignment="Center"/>
                </Grid>
              </CheckBox>
            </DataTemplate>
            """);
        ScrollViewer.SetHorizontalScrollBarVisibility(_tree, ScrollBarVisibility.Disabled);
        ScrollViewer.SetHorizontalScrollMode(_tree, ScrollMode.Disabled);
        var grid = new Grid { RowSpacing = 8 };
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition());
        var heading = new Grid();
        heading.ColumnDefinitions.Add(new ColumnDefinition());
        heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var count = new TextBlock { VerticalAlignment = VerticalAlignment.Center,
            FontWeight = Microsoft.UI.Text.FontWeights.SemiBold };
        var clear = new Button { Content = Mica.Controls.FileIcons.Create("clearSelection"), Width = 32, Height = 32, Padding = new Thickness(0) };
        clear.Click += (_, _) => { _selected.Clear(); Refresh(); Changed?.Invoke(); };
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        var add = new Button { Content = Mica.Controls.FileIcons.Create("addNotebook"), Width = 32, Height = 32, Padding = new Thickness(0) };
        ToolTipService.SetToolTip(add, "添加笔记本"); ToolTipService.SetToolTip(clear, "清空选择");
        actions.Children.Add(add); actions.Children.Add(clear);
        heading.Children.Add(count); Grid.SetColumn(actions, 1); heading.Children.Add(actions);
        grid.Children.Add(heading);
        void RefreshCount()
        {
            count.Text = _selected.Count == 0 ? "选择导出内容" : $"选择导出内容 · 已选 {_selected.Count} 项";
            clear.IsEnabled = _selected.Count > 0;
        }
        _selected.CollectionChanged += (_, _) => RefreshCount(); RefreshCount();
        var frame = new Border { CornerRadius = new CornerRadius(8), BorderThickness = new Thickness(1),
            BorderBrush = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            Background = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            Padding = new Thickness(4), Child = _tree };
        Grid.SetRow(frame, 1); grid.Children.Add(frame); Content = grid;
        var roots = settings.Notebooks.Select(n => (n.Path, n.Name)).ToList();
        foreach (var path in knownPaths.Concat(_selected).Distinct(StringComparer.OrdinalIgnoreCase))
            if (!roots.Any(r => ExportService.Under(path, r.Path))) roots.Add((path, Path.GetFileName(path.TrimEnd('\\'))));
        // 有预选时只展示相关根；其他笔记本通过入口按需加入。
        var visible = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void AddRoot(string path, string name)
        {
            if (!visible.Add(path)) return;
            var node = Create(path, name); _tree.RootNodes.Add(node); Reveal(node); Refresh();
        }
        foreach (var root in roots)
            if (_selected.Count == 0 || _selected.Any(p => ExportService.Under(p, root.Path))) AddRoot(root.Path, root.Item2);
        var menu = new MenuFlyout(); add.Flyout = menu;
        menu.Opening += (_, _) => {
            menu.Items.Clear();
            foreach (var root in roots.Where(r => !visible.Contains(r.Path)))
            {
                var item = new MenuFlyoutItem { Text = root.Item2,
                    Icon = _notebooks.Contains(Path.GetFullPath(root.Path)) ? Mica.Controls.FileIcons.Create("notebook") : new FontIcon { Glyph = "\uE8B7" } };
                item.Click += (_, _) => AddRoot(root.Path, root.Item2); menu.Items.Add(item);
            }
            if (menu.Items.Count == 0) menu.Items.Add(new MenuFlyoutItem { Text = "全部来源已显示", IsEnabled = false });
        };
        _tree.Expanding += (_, args) => Populate(args.Node);
        // 预选深层文件时只展开包含预选项的祖先链，不遍历整个笔记本。
        foreach (var root in _tree.RootNodes) Reveal(root);
        Refresh();
    }
    private static IEnumerable<string> Children(string path)
    {
        try { return System.IO.Directory.EnumerateFileSystemEntries(path)
            .Where(p => !Path.GetFileName(p).StartsWith('.') && !Path.GetFileName(p).StartsWith("~$")
                && (File.GetAttributes(p) & FileAttributes.ReparsePoint) == 0
                && (System.IO.Directory.Exists(p) || Path.GetExtension(p).Equals(".md", StringComparison.OrdinalIgnoreCase)))
            .OrderByDescending(System.IO.Directory.Exists).ThenBy(Path.GetFileName, StringComparer.OrdinalIgnoreCase).ToArray(); }
        catch (IOException) { return []; } catch (UnauthorizedAccessException) { return []; }
    }
    private TreeViewNode Create(string path, string name)
    {
        var directory = System.IO.Directory.Exists(path);
        var entry = new ExportSourceEntry(path, name, directory, _notebooks.Contains(Path.GetFullPath(path)), value => Select(path, value));
        _checks.Add((path, entry));
        return new TreeViewNode { Content = entry, HasUnrealizedChildren = directory };
    }
    private void Populate(TreeViewNode node)
    {
        if (!node.HasUnrealizedChildren || node.Content is not ExportSourceEntry entry) return;
        node.HasUnrealizedChildren = false;
        foreach (var child in Children(entry.Path)) node.Children.Add(Create(child, Path.GetFileName(child)));
        Refresh();
    }
    private void Reveal(TreeViewNode node)
    {
        if (node.Content is not ExportSourceEntry entry || !entry.Directory) return;
        if (!_selected.Any(p => !p.Equals(entry.Path, StringComparison.OrdinalIgnoreCase) && ExportService.Under(p, entry.Path))) return;
        Populate(node); node.IsExpanded = true;
        foreach (var child in node.Children) Reveal(child);
    }
    private void Select(string path, bool selected)
    {
        if (_syncing) return;
        if (selected)
        {
            if (!_selected.Any(p => ExportService.Under(path, p)))
            {
                foreach (var child in _selected.Where(p => ExportService.Under(p, path)).ToArray()) _selected.Remove(child);
                _selected.Add(path);
            }
        }
        else
        {
            // 取消父目录内的一项时，将已选父目录展开成其余子项，不把取消操作变成无效点击。
            var ancestor = _selected.FirstOrDefault(p => !p.Equals(path, StringComparison.OrdinalIgnoreCase) && ExportService.Under(path, p));
            if (ancestor is not null)
            {
                _selected.Remove(ancestor);
                void KeepSiblings(string parent)
                {
                    foreach (var child in Children(parent))
                        if (child.Equals(path, StringComparison.OrdinalIgnoreCase)) continue;
                        else if (ExportService.Under(path, child)) KeepSiblings(child);
                        else _selected.Add(child);
                }
                KeepSiblings(ancestor);
            }
            foreach (var child in _selected.Where(p => ExportService.Under(p, path)).ToArray()) _selected.Remove(child);
        }
        Refresh(); Changed?.Invoke();
    }
    private void Refresh()
    {
        _syncing = true;
        try { foreach (var (path, check) in _checks) check.IsChecked = _selected.Any(p => ExportService.Under(path, p)) ? true : _selected.Any(p => ExportService.Under(p, path)) ? null : false; }
        finally { _syncing = false; }
    }
}

// 节点只保存数据，复选框由模板逐次创建，避免虚拟化回收时复用同一个 UIElement 而产生空白行。
public sealed class ExportSourceEntry : System.ComponentModel.INotifyPropertyChanged
{
    public string Path { get; }
    public string Name { get; }
    public bool Directory { get; }
    public string IconName { get; }
    public Visibility CustomVisibility { get; }
    public Visibility FolderVisibility { get; }
    private bool? _checked;
    private readonly Action<bool> _select;
    public bool? IsChecked {
        get => _checked;
        set { if (_checked == value) return; _checked = value; PropertyChanged?.Invoke(this, new(nameof(IsChecked))); if (value is bool selected) _select(selected); }
    }
    public event System.ComponentModel.PropertyChangedEventHandler? PropertyChanged;
    public ExportSourceEntry(string path, string name, bool directory, bool notebook, Action<bool> select)
    {
        Path = path; Name = name; Directory = directory; _select = select;
        IconName = notebook ? "notebook" : "markdown";
        CustomVisibility = !directory || notebook ? Visibility.Visible : Visibility.Collapsed;
        FolderVisibility = directory && !notebook ? Visibility.Visible : Visibility.Collapsed;
    }
}
