using System.Text.Json;

namespace Mica.IPC.Handlers;

// 原生菜单没有浏览器的 transient user activation；系统剪贴板由宿主读取，不能靠网页权限兜底。
public sealed class EditorClipboardHandler : IIpcHandler
{
    public string Method => "host.editorClipboard";
    public Func<JsonElement?, Task<JsonElement?>>? Requested { get; set; }
    public Task<JsonElement?> HandleAsync(JsonElement? parameters) =>
        Requested?.Invoke(parameters) ?? Task.FromResult<JsonElement?>(null);
}
