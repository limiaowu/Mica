namespace Mica.Services;

public sealed partial class SettingsService
{
    public int NotebookViewMode
    {
        get => Math.Clamp(_state.NotebookViewMode, 0, 2);
        set { var mode = Math.Clamp(value, 0, 2); if (_state.NotebookViewMode != mode) { _state.NotebookViewMode = mode; Save(); } }
    }

    internal IReadOnlyList<string> GetNotebookSortOrder(int mode) =>
        _state.NotebookSortOrders?.GetValueOrDefault(mode) ?? [];

    internal void SetNotebookSortOrder(int mode, List<string>? order)
    {
        var previous = _state.NotebookSortOrders;
        if (order is null && previous?.ContainsKey(mode) != true) return;
        var updated = previous is null ? new Dictionary<int, List<string>>() : new(previous);
        if (order is null) updated.Remove(mode);
        else updated[mode] = order;
        _state.NotebookSortOrders = updated.Count == 0 ? null : updated;
        if (!TrySave()) _state.NotebookSortOrders = previous;
    }
}
