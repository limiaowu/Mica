using System;
using System.Text.Json;
using System.Threading.Tasks;

namespace Mica.IPC.Handlers;

// 接收编辑器内 Ctrl/Cmd+单击的相对 Markdown 链接。路径解析与打开标签必须留在 MainWindow：
// 它持有当前标签的绝对路径和现有 OpenNoteAsync，会在 UI 线程验证后复用同一打开流程。
public class OpenLocalLinkHandler : IIpcHandler
{
    public string Method => "host.openLocalLink";

    public event Action<string>? OpenRequested;

    public Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is { } value
            && value.TryGetProperty("href", out var hrefElement)
            && hrefElement.GetString() is { Length: > 0 } href)
        {
            OpenRequested?.Invoke(href);
        }

        return Task.FromResult<JsonElement?>(null);
    }
}
