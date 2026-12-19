using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Mica.Services;
using Windows.ApplicationModel.DataTransfer;

namespace Mica.Controls;

public sealed partial class EditorCommandLayoutEditor : UserControl
{
    private const string CommandFormat = "Mica.EditorCommand";
    private const string OriginFormat = "Mica.EditorCommandOrigin";
    private readonly string _identity = Guid.NewGuid().ToString("N");
    private readonly ObservableCollection<EditorCommandCatalog.Entry> _active = [];
    private readonly ObservableCollection<EditorCommandCatalog.Entry> _available = [];
    private bool _toolbar;
    private int _columns = 4;
    private string[] _savedLayout = [];
    private Action? _pendingDrop;
    public event Action<string[]>? LayoutChanged;
    public event Action? ResetRequested;

    public EditorCommandLayoutEditor()
    {
        InitializeComponent();
        ActiveCommands.ItemsSource = _active;
        AvailableCommands.ItemsSource = _available;
        // 原生 GridView 重排会处理 DragOver；仍需接收已处理事件以覆盖系统“移动”提示。
        LayoutGrid.AddHandler(UIElement.DragOverEvent, new DragEventHandler(Layout_DragOver), true);
    }

    public void LoadLayout(string[] commands, bool toolbar, int columns)
    {
        _pendingDrop = null;
        _toolbar = toolbar;
        _active.Clear();
        foreach (var id in commands)
            if (EditorCommandCatalog.Find(id) is { } entry) _active.Add(entry);
        FixedMenuPreview.Visibility = toolbar ? Visibility.Collapsed : Visibility.Visible;
        SetColumns(columns);
        RefreshAvailable();
        _savedLayout = _active.Select(entry => entry.Id).ToArray();
    }

    public void SetColumns(int columns)
    {
        // 菜单预览按实际列数换行；工具条横排，超出设置区时换行只是编辑布局。
        _columns = Math.Clamp(columns, 1, 8);
        ActiveCommands.Width = _toolbar ? double.NaN : Math.Min(_columns, Math.Max(1, _active.Count)) * 48;
        UpdateWorkspaceLayout();
    }

    private void LayoutGrid_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (e.PreviousSize.Width != e.NewSize.Width) UpdateWorkspaceLayout();
    }

    private void UpdateWorkspaceLayout()
    {
        // 按配置列数预留左侧空间，不能随已添加图标数量改变备选池的位置。
        var previewWidth = Math.Max(240, _columns * 48 + 12);
        var width = LayoutGrid.ActualWidth;
        var stacked = _toolbar || width > 0 && width < previewWidth + 160 + 16 * 2 + 1;
        var columns = stacked ? 1 : 3;
        if (LayoutGrid.ColumnDefinitions.Count != columns)
        {
            LayoutGrid.ColumnDefinitions.Clear();
            LayoutGrid.RowDefinitions.Clear();
            LayoutGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            LayoutGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            if (stacked)
            {
                LayoutGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                LayoutGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            }
            else
            {
                LayoutGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                LayoutGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            }
            Grid.SetColumn(SectionDivider, stacked ? 0 : 1);
            Grid.SetRow(SectionDivider, stacked ? 1 : 0);
            Grid.SetColumn(AvailablePool, stacked ? 0 : 2);
            Grid.SetRow(AvailablePool, stacked ? 2 : 0);
        }
        if (!stacked) LayoutGrid.ColumnDefinitions[0].Width = new GridLength(previewWidth);
        SectionDivider.Width = stacked ? double.NaN : 1;
        SectionDivider.Height = stacked ? 1 : double.NaN;
        var availableWidth = stacked ? width : previewWidth;
        ActiveCommands.MaxWidth = availableWidth > 12 ? Math.Min(624, availableWidth - 12) : 624;
    }

    private void RestoreDefault_Click(object sender, RoutedEventArgs e) => ResetRequested?.Invoke();

    private void RefreshAvailable()
    {
        // 只增删发生变化的备选项；内部排序不重建命令库或重新绑定图标。
        for (var i = _available.Count - 1; i >= 0; i--)
            if (_active.Contains(_available[i])) _available.RemoveAt(i);
        var index = 0;
        foreach (var entry in EditorCommandCatalog.Entries)
        {
            if (_active.Contains(entry)) continue;
            if (index >= _available.Count || _available[index] != entry) _available.Insert(index, entry);
            index++;
        }
        EmptyHint.Visibility = _active.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        SetColumns(_columns);
    }

    private void SaveLayout()
    {
        var commands = _active.Select(entry => entry.Id).ToArray();
        if (_savedLayout.SequenceEqual(commands)) return;
        RefreshAvailable();
        _savedLayout = commands;
        LayoutChanged?.Invoke(commands);
    }

    private void Layout_DragOver(object sender, DragEventArgs e)
    {
        if (!e.DataView.Contains(CommandFormat)) return;
        var fromActive = e.DataView.Properties.TryGetValue(OriginFormat, out var origin) && (string)origin == _identity + ":active";
        var point = e.GetPosition(AvailablePool);
        var overPool = point.X >= 0 && point.Y >= 0 && point.X <= AvailablePool.ActualWidth && point.Y <= AvailablePool.ActualHeight;
        SetDragCaption(e, e.AcceptedOperation == DataPackageOperation.None ? "不可放置" : overPool && fromActive ? "移除" : fromActive ? "排序" : "添加");
    }

    private static void SetDragCaption(DragEventArgs e, string caption)
    {
        e.DragUIOverride.Caption = caption;
        e.DragUIOverride.IsCaptionVisible = true;
        e.DragUIOverride.IsGlyphVisible = false;
    }

    private void StartDrag(DragItemsStartingEventArgs e, bool active)
    {
        if (e.Items.FirstOrDefault() is not EditorCommandCatalog.Entry entry) { e.Cancel = true; return; }
        if (!active && _active.Contains(entry)) { e.Cancel = true; return; }
        _pendingDrop = null;
        e.Data.SetData(CommandFormat, entry.Id);
        // 同一个布局内部传递元数据，无须异步 GetDataAsync 或重复序列化来源。
        e.Data.Properties[CommandFormat] = entry.Id;
        e.Data.Properties[OriginFormat] = _identity + (active ? ":active" : ":available");
        e.Data.RequestedOperation = active ? DataPackageOperation.Move : DataPackageOperation.Copy;
    }

    private void Active_DragItemsStarting(object sender, DragItemsStartingEventArgs e) => StartDrag(e, true);
    private void Available_DragItemsStarting(object sender, DragItemsStartingEventArgs e) => StartDrag(e, false);

    private void Commands_DragItemsCompleted(ListViewBase sender, DragItemsCompletedEventArgs args)
    {
        var change = _pendingDrop;
        _pendingDrop = null;
        // 源列表完成后再提交跨池操作；内部排序仍由原生 GridView 完成。
        if (args.DropResult != DataPackageOperation.None) change?.Invoke();
        SaveLayout();
    }

    private bool TryGetCommand(DragEventArgs e, out EditorCommandCatalog.Entry? entry, out bool fromActive)
    {
        entry = null;
        fromActive = false;
        if (!e.DataView.Properties.TryGetValue(OriginFormat, out var origin)) return false;
        fromActive = origin as string == _identity + ":active";
        if (!fromActive && origin as string != _identity + ":available") return false;
        if (e.DataView.Properties.TryGetValue(CommandFormat, out var id) && id is string command)
            entry = EditorCommandCatalog.Find(command);
        return entry is not null;
    }

    private void Active_DragOver(object sender, DragEventArgs e)
    {
        if (!TryGetCommand(e, out var entry, out var fromActive)) return;
        var canAdd = !_active.Contains(entry!);
        e.AcceptedOperation = fromActive ? DataPackageOperation.Move : canAdd ? DataPackageOperation.Copy : DataPackageOperation.None;
        SetDragCaption(e, fromActive ? "排序" : canAdd ? "添加" : "已添加");
    }

    private void Active_Drop(object sender, DragEventArgs e)
    {
        // 原生重排不拦截；只记录从本布局备选池添加的动作。
        if (!TryGetCommand(e, out var entry, out var fromActive) || fromActive || _active.Contains(entry!)) return;
        e.Handled = true;
        e.AcceptedOperation = DataPackageOperation.Copy;
        var point = e.GetPosition(ActiveCommands);
        var index = _active.Count;
        for (var i = 0; i < _active.Count; i++)
        {
            if (ActiveCommands.ContainerFromIndex(i) is not FrameworkElement item) continue;
            var bounds = item.TransformToVisual(ActiveCommands).TransformBounds(new Windows.Foundation.Rect(0, 0, item.ActualWidth, item.ActualHeight));
            if (point.Y < bounds.Bottom && (point.Y < bounds.Top || point.X < bounds.X + bounds.Width / 2)) { index = i; break; }
        }
        _pendingDrop = () => _active.Insert(index, entry!);
    }

    private void Remove_DragOver(object sender, DragEventArgs e)
    {
        if (!TryGetCommand(e, out _, out var fromActive)) return;
        e.AcceptedOperation = fromActive ? DataPackageOperation.Move : DataPackageOperation.None;
        if (fromActive) SetDragCaption(e, "移除");
    }

    private void Remove_Drop(object sender, DragEventArgs e)
    {
        if (!TryGetCommand(e, out var entry, out var fromActive) || !fromActive) return;
        e.Handled = true;
        e.AcceptedOperation = DataPackageOperation.Move;
        _pendingDrop = () => _active.Remove(entry!);
    }
}
