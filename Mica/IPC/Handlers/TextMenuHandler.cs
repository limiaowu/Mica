using System;
using System.Text.Json;
using System.Threading.Tasks;

namespace Mica.IPC.Handlers;

// 接收 web 端转发的普通文本右键菜单请求。菜单本体由宿主使用原生 CommandBarFlyout 绘制，
// web 只负责保留/落好 ProseMirror 选区并提供 WebView 视口坐标。
public class TextMenuHandler : IIpcHandler
{
    public string Method => "host.textMenu";

    public record TextMenuInfo(double X, double Y, bool HasSelection, int Id, string Kind,
        bool CanUndo, bool CanRedo, bool InTable, string BlockName, string[] Active, bool Auto = false, bool ClipboardFormats = false);

    public event Action<TextMenuInfo>? MenuRequested;

    public Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is null) return Task.FromResult<JsonElement?>(null);
        var p = parameters.Value;
        double x = p.TryGetProperty("x", out var xe) ? xe.GetDouble() : 0;
        double y = p.TryGetProperty("y", out var ye) ? ye.GetDouble() : 0;
        bool hasSelection = p.TryGetProperty("hasSelection", out var se) && se.ValueKind == JsonValueKind.True;
        string Str(string name) => p.TryGetProperty(name, out var v) ? v.GetString() ?? "" : "";
        bool Flag(string name) => p.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;
        var id = p.TryGetProperty("id", out var idValue) ? idValue.GetInt32() : 0;
        var active = p.TryGetProperty("active", out var a) ? a.Deserialize<string[]>() ?? [] : [];
        MenuRequested?.Invoke(new TextMenuInfo(x, y, hasSelection, id, Str("kind"), Flag("canUndo"), Flag("canRedo"),
            Flag("inTable"), Str("blockName"), active, Flag("auto"), Flag("clipboardFormats")));
        return Task.FromResult<JsonElement?>(null);
    }
}
