using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;

namespace Mica.Services;

internal sealed record UpdateRelease(Version Version, Uri Page, Uri? Download, string? Hash, long Size);

internal sealed class UpdateService
{
    private static readonly HttpClient Http = CreateClient();
    public UpdateRelease? Release { get; private set; }
    public string? Installer { get; private set; }

    public static void CleanupInstalledPackages()
    {
        // 只清理本应用更新缓存中的已安装版本；更高版本保留，方便稍后安装或失败重试。
        try
        {
            if (!Directory.Exists(AppPaths.Updates)) return;
            foreach (var file in Directory.EnumerateFiles(AppPaths.Updates, "Mica-Setup-*-x64.exe*"))
            {
                var match = System.Text.RegularExpressions.Regex.Match(Path.GetFileName(file), @"^Mica-Setup-(\d+\.\d+\.\d+)-x64\.exe(?:\.partial)?$");
                if (!match.Success || !Version.TryParse(match.Groups[1].Value, out var version) || version > new Version(AppPaths.VersionText)) continue;
                try { File.Delete(file); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                { Serilog.Log.Warning(ex, "无法清理已安装版本的更新缓存 {Path}", file); }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        { Serilog.Log.Warning(ex, "无法读取更新缓存目录"); }
    }
    private static HttpClient CreateClient()
    {
        var client = new HttpClient { Timeout = TimeSpan.FromMinutes(30) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("Mica/" + AppPaths.VersionText);
        return client;
    }

    public async Task CheckAsync(CancellationToken cancellation)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        // Release 附件走 github.com，不消耗共享出口的匿名 REST API 配额。
        if (await CheckManifestAsync(timeout.Token)) return;
        using var response = await Http.GetAsync("https://api.github.com/repos/limiaowu/Mica/releases/latest", timeout.Token);
        if (response.StatusCode == HttpStatusCode.NotFound) { Release = null; Installer = null; return; }
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
            throw new InvalidOperationException("GitHub API 请求额度已耗尽；当前 Release 尚未提供 update.json。请稍后重试或手动下载。");
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(timeout.Token));
        var root = json.RootElement;
        var tag = root.GetProperty("tag_name").GetString() ?? "";
        if (root.GetProperty("prerelease").GetBoolean() || root.GetProperty("draft").GetBoolean() ||
            !System.Text.RegularExpressions.Regex.IsMatch(tag, @"^[vV]?\d+\.\d+\.\d+$") ||
            !Version.TryParse(tag.TrimStart('v', 'V'), out var version) || version <= new Version(AppPaths.VersionText))
        { Release = null; Installer = null; return; }
        // 固定仓库、固定资产名；不接受任意更新服务器或远程传入的执行参数。
        var page = new Uri("https://github.com/limiaowu/Mica/releases/tag/" + Uri.EscapeDataString(tag));
        Uri? download = null; string? hash = null; long size = 0;
        foreach (var asset in root.GetProperty("assets").EnumerateArray())
        {
            if (asset.GetProperty("name").GetString() != $"Mica-Setup-{version.ToString(3)}-x64.exe") continue;
            var url = asset.GetProperty("browser_download_url").GetString()!;
            if (!url.StartsWith("https://github.com/limiaowu/Mica/releases/download/", StringComparison.Ordinal)) continue;
            size = asset.GetProperty("size").GetInt64();
            if (!asset.TryGetProperty("digest", out var digest)) continue;
            var value = digest.GetString();
            if (value is null || !value.StartsWith("sha256:") || value.Length != 71 ||
                !value[7..].All(Uri.IsHexDigit) || size <= 0 || size > 2L * 1024 * 1024 * 1024) continue;
            download = new Uri(url); hash = value[7..]; break;
        }
        if (Release?.Version != version) Installer = null;
        Release = new UpdateRelease(version, page, download, hash, size);
        // 重启后恢复已完整下载的安装包；自动下载关闭也不必重复下载。
        var cached = Path.Combine(AppPaths.Updates, $"Mica-Setup-{version.ToString(3)}-x64.exe");
        Installer = ShellIntegrationService.IsInstalled && download is not null && File.Exists(cached) && await VerifyAsync(cached, Release, timeout.Token)
            ? cached : null;
    }

    private async Task<bool> CheckManifestAsync(CancellationToken cancellation)
    {
        using var response = await Http.GetAsync("https://github.com/limiaowu/Mica/releases/latest/download/update.json", cancellation);
        if (response.StatusCode == HttpStatusCode.NotFound) return false;
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellation));
        var data = json.RootElement;
        var text = data.GetProperty("version").GetString() ?? "";
        if (!System.Text.RegularExpressions.Regex.IsMatch(text, @"^\d+\.\d+\.\d+$") || !Version.TryParse(text, out var version))
            throw new InvalidDataException("更新清单的版本号无效。");
        if (version <= new Version(AppPaths.VersionText)) { Release = null; Installer = null; return true; }
        var hash = data.GetProperty("sha256").GetString() ?? "";
        var size = data.GetProperty("size").GetInt64();
        if (hash.Length != 64 || !hash.All(Uri.IsHexDigit) || size <= 0 || size > 2L * 1024 * 1024 * 1024)
            throw new InvalidDataException("更新清单的校验信息无效。");
        var prefix = "https://github.com/limiaowu/Mica/releases/";
        var release = new UpdateRelease(version, new Uri(prefix + "tag/v" + text),
            new Uri(prefix + $"download/v{text}/Mica-Setup-{text}-x64.exe"), hash, size);
        Release = release;
        var cached = Path.Combine(AppPaths.Updates, $"Mica-Setup-{text}-x64.exe");
        Installer = ShellIntegrationService.IsInstalled && File.Exists(cached) && await VerifyAsync(cached, release, cancellation) ? cached : null;
        return true;
    }

    public async Task DownloadAsync(IProgress<double> progress, CancellationToken cancellation)
    {
        var release = Release ?? throw new InvalidOperationException("请先检查更新。");
        if (!ShellIntegrationService.IsInstalled || release.Download is null || release.Hash is null)
            throw new InvalidOperationException("此版本暂不支持应用内下载，请前往发布页面。");
        Directory.CreateDirectory(AppPaths.Updates);
        var target = Path.Combine(AppPaths.Updates, $"Mica-Setup-{release.Version.ToString(3)}-x64.exe");
        if (File.Exists(target) && await VerifyAsync(target, release, cancellation)) { Installer = target; return; }
        var partial = target + ".partial";
        try
        {
            using var response = await Http.GetAsync(release.Download, HttpCompletionOption.ResponseHeadersRead, cancellation);
            response.EnsureSuccessStatusCode();
            await using (var source = await response.Content.ReadAsStreamAsync(cancellation))
            await using (var destination = new FileStream(partial, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true))
            {
                var buffer = new byte[81920]; long total = 0; int count;
                while ((count = await source.ReadAsync(buffer, cancellation)) > 0)
                {
                    total += count;
                    if (total > release.Size) throw new IOException("更新包大小异常。");
                    await destination.WriteAsync(buffer.AsMemory(0, count), cancellation);
                    progress.Report(100.0 * total / release.Size);
                }
            }
            if (!await VerifyAsync(partial, release, cancellation)) throw new IOException("更新包校验失败，请重新下载。");
            File.Move(partial, target, true);
            Installer = target;
        }
        finally { if (File.Exists(partial)) File.Delete(partial); }
    }

    private static async Task<bool> VerifyAsync(string path, UpdateRelease release, CancellationToken cancellation)
    {
        await using var stream = File.OpenRead(path);
        return stream.Length == release.Size && string.Equals(Convert.ToHexString(await SHA256.HashDataAsync(stream, cancellation)), release.Hash, StringComparison.OrdinalIgnoreCase);
    }

    public async Task StartInstallerAfterExitAsync()
    {
        if (!ShellIntegrationService.IsInstalled || Installer is null || Release is null ||
            !await VerifyAsync(Installer, Release, CancellationToken.None)) throw new IOException("更新包已失效，请重新下载。");
        var helper = Path.Combine(AppPaths.Updates, "apply-update.ps1");
        File.Copy(Path.Combine(AppContext.BaseDirectory, "apply-update.ps1"), helper, true);
        var readyFile = Path.Combine(AppPaths.Updates, $"update-{Guid.NewGuid():N}.ready");
        var start = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe"))
        { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = AppPaths.Updates };
        foreach (var value in new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper,
            "-ParentId", Environment.ProcessId.ToString(), "-ParentStartTicks", Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(),
            "-Installer", Installer, "-ExpectedHash", Release.Hash!, "-InstallDirectory", Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory),
            "-ReadyFile", readyFile })
            start.ArgumentList.Add(value);
        using var process = Process.Start(start) ?? throw new IOException("无法启动更新安装向导。");
        try
        {
            var timer = Stopwatch.StartNew();
            while (!File.Exists(readyFile))
            {
                if (process.HasExited) throw new IOException("更新助手启动失败，请查看更新目录中的 last-update-error.txt，或手动运行已下载的安装包。");
                if (timer.Elapsed > TimeSpan.FromSeconds(15))
                {
                    process.Kill();
                    throw new IOException("更新助手启动超时，Mica 将保持打开，请稍后重试。");
                }
                await Task.Delay(100);
            }
            Serilog.Log.Information("更新助手已就绪，准备退出并安装 {Version}，安装包 {Installer}，SHA256 {Hash}", Release.Version, Installer, Release.Hash);
        }
        finally { if (File.Exists(readyFile)) File.Delete(readyFile); }
    }
}
