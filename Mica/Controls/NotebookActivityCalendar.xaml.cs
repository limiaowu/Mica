using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Mica.Services;

namespace Mica.Controls;

// 一年最多 366 格；只读取本地活动快照，不扫描笔记正文或文件修改时间。
public sealed partial class NotebookActivityCalendar : UserControl
{
    private NotebookActivityService? _activity;
    private string? _notebookId;
    private int _year = DateTime.Today.Year;
    private DateOnly _today;
    private readonly DispatcherTimer _clock = new() { Interval = TimeSpan.FromMinutes(1) };

    public NotebookActivityCalendar()
    {
        InitializeComponent();
        SizeChanged += (_, e) =>
        {
            var narrow = e.NewSize.Width < 440;
            Grid.SetRow(CalendarLegend, narrow ? 1 : 0);
            Grid.SetColumn(CalendarLegend, narrow ? 0 : 1);
            Grid.SetColumnSpan(CalendarLegend, narrow ? 3 : 1);
        };
        Loaded += (_, _) => { Render(); _clock.Start(); };
        Unloaded += (_, _) => _clock.Stop();
        _clock.Tick += (_, _) => { if (_today != DateOnly.FromDateTime(DateTime.Today)) Render(); };
    }

    public void Show(NotebookActivityService activity, string notebookId)
    {
        _activity = activity; _notebookId = notebookId;
        _year = DateTime.Today.Year;
        Render();
    }
    private void Previous_Click(object sender, RoutedEventArgs e) { _year--; Render(); }
    private void Next_Click(object sender, RoutedEventArgs e) { _year++; Render(); }

    private void Render()
    {
        if (_activity is null || _notebookId is null) return;
        _today = DateOnly.FromDateTime(DateTime.Today);
        _year = Math.Clamp(_year, _activity.FirstYear, _today.Year);
        YearLabel.Text = _year.ToString();
        PreviousYear.IsEnabled = _year > _activity.FirstYear;
        NextYear.IsEnabled = _year < _today.Year;
        ToolTipService.SetToolTip(CalendarHeader, _activity.Available
            ? "每格为当天编辑的不同笔记数，悬停查看日期与篇数。只记录在 Mica 中的实际编辑，不补造历史。"
            : "活动记录无法读取，原文件已保留。");
        var counts = _activity.GetYear(_notebookId, _year);
        var first = new DateOnly(_year, 1, 1);
        var offset = ((int)first.DayOfWeek + 6) % 7; // 周一在顶行。
        var days = DateTime.IsLeapYear(_year) ? 366 : 365;
        var weeks = (offset + days + 6) / 7;
        CalendarGrid.Children.Clear(); CalendarGrid.RowDefinitions.Clear(); CalendarGrid.ColumnDefinitions.Clear();
        CalendarGrid.ColumnDefinitions.Add(new() { Width = new GridLength(24) });
        for (var i = 0; i < weeks; i++) CalendarGrid.ColumnDefinitions.Add(new() { Width = new GridLength(14) });
        CalendarGrid.RowDefinitions.Add(new() { Height = new GridLength(22) });
        for (var i = 0; i < 7; i++) CalendarGrid.RowDefinitions.Add(new() { Height = new GridLength(14) });
        for (var i = 0; i < 7; i += 2)
        {
            var label = new TextBlock { Text = new[] { "一", "三", "五", "日" }[i / 2], FontSize = 11 };
            Grid.SetRow(label, i + 1); CalendarGrid.Children.Add(label);
        }
        for (var i = 0; i < days; i++)
        {
            var date = first.AddDays(i);
            var column = (offset + i) / 7 + 1;
            var row = (offset + i) % 7 + 1;
            if (date.Day == 1)
            {
                var month = new TextBlock { Text = $"{date.Month}月", FontSize = 11 };
                Grid.SetColumn(month, column); Grid.SetColumnSpan(month, Math.Min(3, weeks - column + 1));
                CalendarGrid.Children.Add(month);
            }
            if (date > _today) continue; // 未来日期留白，避免误读为零活动。
            var count = counts.GetValueOrDefault(date);
            var level = count == 0 ? 0 : count <= 2 ? 1 : count <= 5 ? 2 : count <= 9 ? 3 : 4;
            var cell = (Border)((DataTemplate)Resources[$"Day{level}"]).LoadContent();
            var description = $"{date:yyyy-MM-dd}，编辑 {count} 篇笔记";
            ToolTipService.SetToolTip(cell, description);
            AutomationProperties.SetName(cell, description);
            AutomationProperties.SetAccessibilityView(cell, Microsoft.UI.Xaml.Automation.Peers.AccessibilityView.Content);
            Grid.SetColumn(cell, column); Grid.SetRow(cell, row);
            CalendarGrid.Children.Add(cell);
        }
    }
}
