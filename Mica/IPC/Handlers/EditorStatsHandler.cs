using System;
using System.Text.Json;
using System.Threading.Tasks;

namespace Mica.IPC.Handlers;

// Receives word/character counts pushed from the editor (Web → Host) and raises
// an event the window subscribes to for the status bar. Registered as a singleton
// so the subscribed instance is the same one the router dispatches to.
public class EditorStatsHandler : IIpcHandler
{
    public string Method => "editor.stats";

    public record Stats(int Words, int Chars, bool HasSelection, int SelectedWords, int SelectedChars, int CharsWithSpaces, int Han, int SelectedCharsWithSpaces, int SelectedHan);
    public event Action<Stats>? StatsUpdated;

    public Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is null) return Task.FromResult<JsonElement?>(null);

        var words = parameters.Value.GetProperty("words").GetInt32();
        var chars = parameters.Value.GetProperty("chars").GetInt32();
        var p = parameters.Value;
        StatsUpdated?.Invoke(new Stats(words, chars,
            p.TryGetProperty("hasSelection", out var selection) && selection.GetBoolean(),
            p.TryGetProperty("selectedWords", out var sw) ? sw.GetInt32() : 0,
            p.TryGetProperty("selectedChars", out var sc) ? sc.GetInt32() : 0,
            p.TryGetProperty("charsWithSpaces", out var spaces) ? spaces.GetInt32() : chars,
            p.TryGetProperty("han", out var han) ? han.GetInt32() : 0,
            p.TryGetProperty("selectedCharsWithSpaces", out var ss) ? ss.GetInt32() : 0,
            p.TryGetProperty("selectedHan", out var sh) ? sh.GetInt32() : 0));

        return Task.FromResult<JsonElement?>(null);
    }
}
