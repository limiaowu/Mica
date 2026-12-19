using System.Text.Json;
using Mica.Services;
using Serilog;

namespace Mica.IPC.Handlers;

public class NoteSaveHandler : IIpcHandler
{
    private readonly DocumentSessionService _sessions;
    // WebView2 保证消息到达顺序，但 IpcRouter 的事件入口是 async void，不同 note.save
    // 处理可能并发。串行化同一编辑器的写入，确保“排空保存”请求一定等到此前自动保存落盘。
    private readonly SemaphoreSlim _saveGate = new(1, 1);

    public NoteSaveHandler(DocumentSessionService sessions)
    {
        _sessions = sessions;
    }

    public string Method => "note.save";

    public async Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is null) return null;

        var relPath = parameters.Value.GetProperty("relPath").GetString();
        var body = parameters.Value.GetProperty("body").GetString();

        if (relPath is null || body is null)
        {
            Log.Warning("note.save called with null relPath or body");
            return null;
        }

        await _saveGate.WaitAsync();
        try
        {
            var session = parameters.Value.GetProperty("session").GetString() ?? "";
            await _sessions.SaveAsync(relPath, session, body, parameters.Value.GetProperty("edit").GetInt64());
            var result = new { savedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
            return JsonSerializer.SerializeToElement(result);
        }
        catch (Exception ex)
        {
            Log.Error(ex, "Failed to save note: {RelPath}", relPath);
            throw;
        }
        finally
        {
            _saveGate.Release();
        }
    }
}
