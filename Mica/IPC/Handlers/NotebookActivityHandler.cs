using System.Text.Json;
using Mica.Services;

namespace Mica.IPC.Handlers;

public sealed class NotebookActivityHandler(DocumentSessionService sessions, NotebookActivityService activity) : IIpcHandler
{
    public string Method => "notebook.activity";
    public async Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is not { } value) return null;
        var path = value.GetProperty("path").GetString();
        var session = value.GetProperty("session").GetString();
        if (path is not null && session is not null && await sessions.IsCurrentSessionAsync(path, session)) activity.Record(path);
        return null;
    }
}
