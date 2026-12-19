using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Mica.Services;

namespace Mica.Views;

public sealed partial class SettingsPage
{
    private bool _editorLayoutsWired;
    private void LoadEditorInteractionSettings()
    {
        SettingsAutoSelectionMenuToggle.IsOn = _settings.EditorAutoSelectionMenu;
        SettingsFormattingToolbarToggle.IsOn = _settings.EditorShowFormattingToolbar;
        SettingsSourceLineNumberMode.SelectedIndex = _settings.EditorSourceLineNumberMode;
        SettingsToolbarTransparency.Value = _settings.EditorToolbarTransparency;
        SettingsMenuMaterial.SelectedIndex = _settings.EditorUseAcrylicMenus ? 1 : 0;
        SettingsToolbarTransparencyText.Text = $"{_settings.EditorToolbarTransparency}%";
        SettingsContextColumns.Value = _settings.EditorContextMenuColumns;
        SettingsContextCommandList.LoadLayout(_settings.EditorContextCommands, false, _settings.EditorContextMenuColumns);
        SettingsToolbarCommandList.LoadLayout(_settings.EditorToolbarCommands, true, 8);
        if (_editorLayoutsWired) return;
        _editorLayoutsWired = true;
        SettingsContextCommandList.LayoutChanged += commands => { _settings.EditorContextCommands = commands; EditorConfigChanged?.Invoke(); };
        SettingsToolbarCommandList.LayoutChanged += commands => { _settings.EditorToolbarCommands = commands; EditorConfigChanged?.Invoke(); };
        SettingsContextCommandList.ResetRequested += () => ResetEditorCommands(false);
        SettingsToolbarCommandList.ResetRequested += () => ResetEditorCommands(true);
    }

    private void SettingsEditorInteraction_Toggled(object sender, RoutedEventArgs e)
    {
        if (_loadingSettings) return;
        _settings.EditorAutoSelectionMenu = SettingsAutoSelectionMenuToggle.IsOn;
        _settings.EditorShowFormattingToolbar = SettingsFormattingToolbarToggle.IsOn;
        EditorConfigChanged?.Invoke();
    }

    private void SettingsContextColumns_Changed(NumberBox sender, NumberBoxValueChangedEventArgs args)
    {
        if (_loadingSettings || double.IsNaN(sender.Value)) return;
        _settings.EditorContextMenuColumns = (int)sender.Value;
        SettingsContextCommandList.SetColumns(_settings.EditorContextMenuColumns);
        EditorConfigChanged?.Invoke();
    }

    private void SettingsFormattingTransparency_Changed(object sender, Microsoft.UI.Xaml.Controls.Primitives.RangeBaseValueChangedEventArgs args)
    {
        if (_loadingSettings) return;
        var value = (int)Math.Round(args.NewValue);
        SettingsToolbarTransparencyText.Text = $"{value}%";
        _settings.EditorToolbarTransparency = value;
        EditorConfigChanged?.Invoke();
    }

    private void SettingsSourceLineNumberMode_Changed(object sender, SelectionChangedEventArgs args)
    {
        if (_loadingSettings || SettingsSourceLineNumberMode.SelectedIndex < 0) return;
        _settings.EditorSourceLineNumberMode = SettingsSourceLineNumberMode.SelectedIndex;
        EditorConfigChanged?.Invoke();
    }

    private void SettingsMenuMaterial_Changed(object sender, SelectionChangedEventArgs args)
    {
        if (_loadingSettings || SettingsMenuMaterial.SelectedIndex < 0) return;
        _settings.EditorUseAcrylicMenus = SettingsMenuMaterial.SelectedIndex == 1;
        EditorConfigChanged?.Invoke();
    }

    private void ResetEditorCommands(bool toolbar)
    {
        if (toolbar)
        {
            _settings.EditorToolbarCommands = EditorCommandCatalog.DefaultToolbar;
            SettingsToolbarCommandList.LoadLayout(_settings.EditorToolbarCommands, true, 8);
        }
        else
        {
            _settings.EditorContextCommands = EditorCommandCatalog.DefaultContext;
            _settings.EditorContextMenuColumns = 4;
            SettingsContextColumns.Value = 4;
            SettingsContextCommandList.LoadLayout(_settings.EditorContextCommands, false, 4);
        }
        EditorConfigChanged?.Invoke();
    }
}
