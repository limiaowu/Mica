using System.Text.Json;
using Mica.Services;

namespace Mica.IPC.Handlers;

public sealed class NoteChangedHandler(DocumentSessionService sessions) : IIpcHandler
{
    public string Method => "note.changed";
    public async Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is not { } p) return null;
        await sessions.ChangeAsync(p.GetProperty("relPath").GetString()!,
            p.GetProperty("session").GetString()!, p.GetProperty("body").GetString()!, p.GetProperty("edit").GetInt64());
        return null;
    }
}
