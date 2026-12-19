using System.Text.Json;

namespace Mica.IPC.Handlers;

public sealed class CodeLanguageMenuHandler : IIpcHandler
{
    public string Method => "host.codeLanguageMenu";
    public record LanguageChoice(string Name, string Value, string[] Aliases);
    public record MenuInfo(int Id, double X, double Y, string Current, LanguageChoice[] Languages);
    public event Action<MenuInfo>? Requested;

    public Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is not { } p) return Task.FromResult<JsonElement?>(null);
        var languages = p.GetProperty("languages").EnumerateArray().Select(item => new LanguageChoice(
            item.GetProperty("name").GetString() ?? "",
            item.GetProperty("value").GetString() ?? "",
            item.GetProperty("aliases").EnumerateArray().Select(alias => alias.GetString() ?? "").ToArray())).ToArray();
        Requested?.Invoke(new MenuInfo(p.GetProperty("id").GetInt32(), p.GetProperty("x").GetDouble(),
            p.GetProperty("y").GetDouble(), p.GetProperty("current").GetString() ?? "", languages));
        return Task.FromResult<JsonElement?>(null);
    }
}
