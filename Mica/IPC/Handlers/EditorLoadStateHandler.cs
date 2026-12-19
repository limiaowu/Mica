using System.Text.Json;

namespace Mica.IPC.Handlers;

// 只接收已完成的加载会话；主窗口再次核对当前路径和会话，旧标签的回调不能结束新加载。
public sealed class EditorLoadStateHandler(Action<string, string, bool> completed) : IIpcHandler
{
    public string Method => "editor.loadFinished";

    public Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is { } p && p.TryGetProperty("relPath", out var path) &&
            p.TryGetProperty("session", out var session) && p.TryGetProperty("success", out var success) &&
            path.GetString() is { } relPath && session.GetString() is { Length: > 0 } token)
            completed(relPath, token, success.GetBoolean());
        return Task.FromResult<JsonElement?>(null);
    }
}
