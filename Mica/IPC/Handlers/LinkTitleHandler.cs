using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Mica.IPC.Handlers;

public sealed class LinkTitleHandler : IIpcHandler
{
    public string Method => "link.title";
    // 不携带浏览器登录态或笔记内容；仅请求用户刚粘贴/主动转换的网址。
    private static readonly HttpClient Client = new(new HttpClientHandler
    {
        UseCookies = false,
        AutomaticDecompression = DecompressionMethods.All,
        MaxAutomaticRedirections = 4,
    });

    public async Task<JsonElement?> HandleAsync(JsonElement? parameters)
    {
        var url = parameters?.TryGetProperty("url", out var value) == true ? value.GetString() : null;
        string? title = null;
        if (Uri.TryCreate(url, UriKind.Absolute, out var uri) &&
            uri.Scheme is "http" or "https" && string.IsNullOrEmpty(uri.UserInfo))
        {
            try
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                using var req = new HttpRequestMessage(HttpMethod.Get, uri);
                req.Headers.UserAgent.ParseAdd("Mozilla/5.0 Mica/0.1");
                using var response = await Client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
                response.EnsureSuccessStatusCode();
                var contentType = response.Content.Headers.ContentType;
                if (contentType?.MediaType is "text/html" or "application/xhtml+xml")
                {
                    using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
                    var buffer = new byte[262144];
                    var length = 0;
                    while (length < buffer.Length)
                    {
                        var count = await stream.ReadAsync(buffer.AsMemory(length), timeout.Token);
                        if (count == 0) break;
                        length += count;
                        if (Encoding.UTF8.GetString(buffer, 0, length).Contains("</title>", StringComparison.OrdinalIgnoreCase)) break;
                    }
                    var encoding = Encoding.UTF8;
                    if (!string.IsNullOrEmpty(contentType.CharSet))
                    {
                        try { encoding = Encoding.GetEncoding(contentType.CharSet.Trim('"')); } catch (ArgumentException) { }
                    }
                    var html = encoding.GetString(buffer, 0, length);
                    var match = Regex.Match(html, @"<title\b[^>]*>([\s\S]*?)</title\s*>", RegexOptions.IgnoreCase, TimeSpan.FromMilliseconds(100));
                    if (match.Success)
                    {
                        var decoded = WebUtility.HtmlDecode(match.Groups[1].Value);
                        title = Regex.Replace(decoded, @"\s+", " ").Trim();
                        if (title.Length > 300) title = title[..300];
                        if (title.Length == 0) title = null;
                    }
                }
            }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException or RegexMatchTimeoutException)
            {
                // 标题是可选增强，超时/离线/反爬均保留已插入的 URL 链接。
            }
        }
        return JsonSerializer.SerializeToElement(new { title });
    }
}
