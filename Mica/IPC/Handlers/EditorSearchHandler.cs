using System.Text.Json;

namespace Mica.IPC.Handlers;

public class EditorSearchHandler : IIpcHandler
{
    public string Method => "editor.searchStatus";
    public event Action<int, int>? Updated;
    public Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is { } p)
            Updated?.Invoke(p.GetProperty("current").GetInt32(), p.GetProperty("total").GetInt32());
        return Task.FromResult<JsonElement?>(null);
    }
}
