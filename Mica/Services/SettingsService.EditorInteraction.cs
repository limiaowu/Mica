namespace Mica.Services;

public sealed partial class SettingsService
{
    // 0：首行、当前行与整十行；1：每一行。沿用稀疏模式作为默认。
    public int EditorSourceLineNumberMode { get => _state.EditorSourceLineNumberMode == 1 ? 1 : 0; set { _state.EditorSourceLineNumberMode = value == 1 ? 1 : 0; Save(); } }
    public bool EditorAutoSelectionMenu { get => _state.EditorAutoSelectionMenu; set { _state.EditorAutoSelectionMenu = value; Save(); } }
    public bool EditorShowFormattingToolbar { get => _state.EditorShowFormattingToolbar; set { _state.EditorShowFormattingToolbar = value; Save(); } }
    public int EditorToolbarTransparency { get => Math.Clamp(_state.EditorToolbarTransparency, 0, 100); set { _state.EditorToolbarTransparency = Math.Clamp(value, 0, 100); Save(); } }
    public bool EditorUseAcrylicMenus { get => _state.EditorUseAcrylicMenus; set { _state.EditorUseAcrylicMenus = value; Save(); } }
    public int EditorContextMenuColumns { get => Math.Clamp(_state.EditorContextMenuColumns, 1, 8); set { _state.EditorContextMenuColumns = Math.Clamp(value, 1, 8); Save(); } }
    // null 表示使用版本默认布局；空数组是用户明确选择隐藏所有普通命令，不能用默认值覆盖。
    public string[] EditorContextCommands { get => EditorCommandCatalog.Normalize(_state.EditorContextCommands, EditorCommandCatalog.DefaultContext); set { _state.EditorContextCommands = EditorCommandCatalog.Normalize(value, []); Save(); } }
    public string[] EditorToolbarCommands { get => EditorCommandCatalog.Normalize(_state.EditorToolbarCommands, EditorCommandCatalog.DefaultToolbar); set { _state.EditorToolbarCommands = EditorCommandCatalog.Normalize(value, []); Save(); } }
}
