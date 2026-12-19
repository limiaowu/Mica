using System.Text.Json;
using Windows.ApplicationModel.DataTransfer;

namespace Mica;

public sealed partial class MainWindow
{
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetClipboardSequenceNumber();

    private long _clipboardWriteVersion;
    private const string ImageStructureFormat = "application/x-mica-image-structure+json";
    private const string DocumentSliceFormat = "application/x-mica-document-slice+json";

    private Task<JsonElement?> EditorClipboardRequestAsync(JsonElement? parameters)
    {
        var completion = new TaskCompletionSource<JsonElement?>();
        DispatcherQueue.TryEnqueue(async () =>
        {
            try
            {
                if (parameters?.TryGetProperty("action", out var feedbackAction) == true && feedbackAction.GetString() == "feedback")
                {
                    var message = parameters.Value.GetProperty("message").GetString() ?? "剪贴板操作未完成。";
                    ShowOperationNotice("剪贴板", message, Microsoft.UI.Xaml.Controls.InfoBarSeverity.Warning);
                    completion.SetResult(JsonSerializer.SerializeToElement(new { ok = true }));
                    return;
                }
                if (parameters?.TryGetProperty("action", out var action) == true && action.GetString() == "write")
                {
                    var version = ++_clipboardWriteVersion;
                    var sequence = GetClipboardSequenceNumber();
                    var package = new DataPackage();
                    var p = parameters.Value;
                    if (p.TryGetProperty("text", out var text)) package.SetText(text.GetString() ?? "");
                    if (p.TryGetProperty("html", out var html) && !string.IsNullOrEmpty(html.GetString()))
                        package.SetHtmlFormat(HtmlFormatHelper.CreateHtmlFormat(html.GetString()));
                    if (p.TryGetProperty("imageStructure", out var structure) && structure.ValueKind == JsonValueKind.String)
                        package.SetData(ImageStructureFormat, structure.GetString());
                    if (p.TryGetProperty("documentSlice", out var slice) && slice.ValueKind == JsonValueKind.String)
                        package.SetData(DocumentSliceFormat, slice.GetString());
                    // 标准文件/位图供外部程序使用；结构与 HTML 仍保留 Mica 的布局和图片属性。
                    if (p.TryGetProperty("paths", out var paths) && paths.ValueKind == JsonValueKind.Array)
                    {
                        var files = new List<Windows.Storage.StorageFile>();
                        foreach (var path in paths.EnumerateArray())
                        {
                            var full = path.GetString();
                            if (!string.IsNullOrEmpty(full) && File.Exists(full))
                                files.Add(await Windows.Storage.StorageFile.GetFileFromPathAsync(Path.GetFullPath(full)));
                        }
                        if (files.Count > 0) package.SetStorageItems(files);
                        if (files.Count == 1)
                            package.SetBitmap(Windows.Storage.Streams.RandomAccessStreamReference.CreateFromFile(files[0]));
                    }
                    if (version != _clipboardWriteVersion || sequence != GetClipboardSequenceNumber())
                        throw new InvalidOperationException("复制期间剪贴板已变化，已取消旧操作。");
                    Clipboard.SetContent(package);
                    Clipboard.Flush();
                    completion.SetResult(JsonSerializer.SerializeToElement(new { ok = true }));
                    return;
                }
                var content = Clipboard.GetContent();
                var plain = content.Contains(StandardDataFormats.Text) ? await content.GetTextAsync() : "";
                if (plain.Length == 0 && content.Contains(StandardDataFormats.WebLink)) plain = (await content.GetWebLinkAsync()).AbsoluteUri;
                var rich = content.Contains(StandardDataFormats.Html) ? HtmlFormatHelper.GetStaticFragment(await content.GetHtmlFormatAsync()) : "";
                // 使用同一剪贴板快照，避免异步读文本后又从新一次复制中取图片。
                var imageStructure = content.Contains(ImageStructureFormat)
                    ? await content.GetDataAsync(ImageStructureFormat) as string : null;
                var documentSlice = content.Contains(DocumentSliceFormat)
                    ? await content.GetDataAsync(DocumentSliceFormat) as string : null;
                var images = string.IsNullOrEmpty(imageStructure) ? await ReadClipboardImagesAsync(content) : [];
                completion.SetResult(JsonSerializer.SerializeToElement(new
                {
                    text = plain, html = rich, imageStructure, documentSlice,
                    images = images.Select(image => new { base64 = Convert.ToBase64String(image.bytes), ext = image.ext, name = image.sourceName }),
                }));
            }
            catch (Exception ex) { completion.SetException(ex); }
        });
        return completion.Task;
    }
}
