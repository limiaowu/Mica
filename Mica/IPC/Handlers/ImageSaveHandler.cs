using System.Text.Json;
using Mica.Services;
using Serilog;

namespace Mica.IPC.Handlers;

// 粘贴/拖入图片：web 发图片字节（base64）+ 笔记绝对路径，宿主按存储模式落盘，回传要写进 .md 的 src。
public class ImageSaveHandler : IIpcHandler
{
    private readonly FileService _fileService;
    private readonly SettingsService _settings;

    public ImageSaveHandler(FileService fileService, SettingsService settings)
    {
        _fileService = fileService;
        _settings = settings;
    }

    public string Method => "image.save";

    public async Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        if (parameters is null) return null;
        var p = parameters.Value;

        var noteAbsPath = p.GetProperty("noteAbsPath").GetString();
        var dataBase64 = p.TryGetProperty("dataBase64", out var data) ? data.GetString() : null;
        var sourcePath = p.TryGetProperty("sourcePath", out var source) ? source.GetString() : null;
        var ext = p.TryGetProperty("ext", out var e) ? e.GetString() : "png";
        var sourceName = p.TryGetProperty("sourceName", out var s) ? s.GetString() : null;

        if (string.IsNullOrEmpty(noteAbsPath) || (string.IsNullOrEmpty(dataBase64) && string.IsNullOrEmpty(sourcePath)))
        {
            Log.Warning("image.save called with null noteAbsPath or data");
            return null;
        }

        try
        {
            // 本地资产由宿主直接读取，不绕行仅服务 img 元素的 WebView2 图片域。
            // 保存仍复用同一入口，目标模式和迁移目录规则保持一致。
            var root = _settings.ResolveStorageRoot(noteAbsPath);
            var mode = _settings.ResolveImageStorageMode(noteAbsPath);
            string src;
            if (!string.IsNullOrEmpty(sourcePath))
            {
                if (!Path.IsPathFullyQualified(sourcePath))
                    throw new ArgumentException("图片来源必须是绝对路径。", nameof(sourcePath));
                src = await _fileService.SaveImageFromFileAsync(noteAbsPath, root, sourcePath, mode);
            }
            else src = await _fileService.SavePastedImageAsync(
                noteAbsPath, root, Convert.FromBase64String(dataBase64!), ext ?? "png", sourceName, mode);
            return JsonSerializer.SerializeToElement(new { src });
        }
        catch (Exception ex)
        {
            Log.Error(ex, "Failed to save pasted image for {Note}", noteAbsPath);
            throw;
        }
    }
}
