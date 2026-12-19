using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Serilog;
using Windows.Graphics.Imaging;

namespace Mica.Services;

/// <summary>
/// 为编辑器生成有尺寸上限的本地图片预览。CSS 缩小只改变显示尺寸，WebView 仍可能解码完整原图；
/// 例如 8000×8000 图片单张就需要约 244 MiB 像素内存。预览保留原文件，裁剪、复制和导出仍读原图。
/// </summary>
internal static class ImagePreviewService
{
    internal const int EditorMaxDimension = 2048;
    private const long MaxCacheBytes = 256L * 1024 * 1024;
    private const int OriginalSizeCapacity = 2048;
    private static readonly ConcurrentDictionary<string, Lazy<Task<string>>> Pending = new(StringComparer.Ordinal);
    private static readonly object OriginalSizeGate = new();
    private static readonly HashSet<string> OriginalSize = new(StringComparer.Ordinal);
    private static readonly Queue<string> OriginalSizeOrder = new();
    // 图册可能同时请求多张超大图。限制并行转码，避免首次生成预览时叠加多份解码工作集。
    // 百兆级图片转码时单个解码器就可能占用数百 MiB。并行两个只会让工作集与磁盘争用叠加，
    // 对阅读体验没有收益；串行生成，已经缓存的预览仍可并行直接返回。
    private static readonly SemaphoreSlim PreviewSlots = new(1, 1);
    private static int _cleanupStarted;

    internal static Task<SoftwareBitmap> DecodeThumbnailAsync(string path, uint maxEdge, CancellationToken ct) => Task.Run(async () =>
    {
        await PreviewSlots.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete,
                64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
            using var input = file.AsRandomAccessStream();
            var decoder = await BitmapDecoder.CreateAsync(input).AsTask(ct);
            if (decoder.PixelWidth == 0 || decoder.PixelHeight == 0) throw new IOException("图片尺寸无效。");
            var scale = Math.Min(1, (double)maxEdge / Math.Max(decoder.PixelWidth, decoder.PixelHeight));
            var transform = new BitmapTransform
            {
                ScaledWidth = Math.Max(1u, (uint)Math.Round(decoder.PixelWidth * scale)),
                ScaledHeight = Math.Max(1u, (uint)Math.Round(decoder.PixelHeight * scale)),
                InterpolationMode = BitmapInterpolationMode.Fant,
            };
            // 在解码阶段按最长边等比缩小，EXIF 旋转后的最长边也不变。
            return await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
                transform, ExifOrientationMode.RespectExifOrientation, ColorManagementMode.ColorManageToSRgb).AsTask(ct);
        }
        finally { PreviewSlots.Release(); }
    }, ct);

    internal static async Task<string> ResolveAsync(string sourcePath)
    {
        StartCleanup();
        var info = new FileInfo(sourcePath);
        var extension = info.Extension.ToLowerInvariant();
        // 动图和矢量必须保留原文件；WebP 也可能是动画，暂不冒险转成静态首帧。
        if (extension is not (".jpg" or ".jpeg" or ".png" or ".bmp" or ".tif" or ".tiff"))
            return sourcePath;

        var fingerprint = $"{sourcePath.ToUpperInvariant()}\0{info.Length}\0{info.LastWriteTimeUtc.Ticks}\0{EditorMaxDimension}";
        lock (OriginalSizeGate)
            if (OriginalSize.Contains(fingerprint)) return sourcePath;
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(fingerprint)));
        var target = Path.Combine(AppPaths.ImagePreviews, key + extension);
        if (File.Exists(target) && new FileInfo(target).Length > 0) return target;

        var lazy = Pending.GetOrAdd(key, _ => new Lazy<Task<string>>(
            () => CreateAsync(sourcePath, target, fingerprint),
            LazyThreadSafetyMode.ExecutionAndPublication));
        try { return await lazy.Value.ConfigureAwait(false); }
        finally { Pending.TryRemove(key, out _); }
    }

    private static async Task<string> CreateAsync(string sourcePath, string target, string fingerprint)
    {
        await PreviewSlots.WaitAsync().ConfigureAwait(false);
        var temp = string.Empty;
        try
        {
            Directory.CreateDirectory(AppPaths.ImagePreviews);
            temp = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
            using var inputFile = new FileStream(
                sourcePath, FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete, 64 * 1024,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
            using var input = inputFile.AsRandomAccessStream();
            var decoder = await BitmapDecoder.CreateAsync(input);
            var width = decoder.PixelWidth;
            var height = decoder.PixelHeight;
            var largest = Math.Max(width, height);
            if (largest <= EditorMaxDimension)
            {
                lock (OriginalSizeGate)
                {
                    if (OriginalSize.Add(fingerprint)) OriginalSizeOrder.Enqueue(fingerprint);
                    while (OriginalSizeOrder.Count > OriginalSizeCapacity)
                        OriginalSize.Remove(OriginalSizeOrder.Dequeue());
                }
                return sourcePath;
            }

            var scale = (double)EditorMaxDimension / largest;
            var scaledWidth = Math.Max(1u, (uint)Math.Round(width * scale));
            var scaledHeight = Math.Max(1u, (uint)Math.Round(height * scale));
            using (var outputFile = new FileStream(
                temp, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None,
                64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan))
            using (var output = outputFile.AsRandomAccessStream())
            {
                // 直接转码会沿用源格式及元数据；JPEG 的 EXIF 方向因此不会被错误烘焙或丢失。
                var encoder = await BitmapEncoder.CreateForTranscodingAsync(output, decoder);
                encoder.BitmapTransform.ScaledWidth = scaledWidth;
                encoder.BitmapTransform.ScaledHeight = scaledHeight;
                encoder.BitmapTransform.InterpolationMode = BitmapInterpolationMode.Fant;
                await encoder.FlushAsync();
                await output.FlushAsync();
            }

            if (File.Exists(target)) File.Delete(temp);
            else File.Move(temp, target);
            return target;
        }
        catch (Exception ex)
        {
            try { if (!string.IsNullOrEmpty(temp) && File.Exists(temp)) File.Delete(temp); } catch { }
            // 个别系统编解码器或特殊图片不支持转码时回退原图，显示功能不能受缓存优化影响。
            Log.Debug(ex, "生成编辑器图片预览失败，回退原图 {Path}", sourcePath);
            return sourcePath;
        }
        finally { PreviewSlots.Release(); }
    }

    private static void StartCleanup()
    {
        if (Interlocked.Exchange(ref _cleanupStarted, 1) != 0) return;
        _ = Task.Run(() =>
        {
            try
            {
                if (!Directory.Exists(AppPaths.ImagePreviews)) return;
                var files = new DirectoryInfo(AppPaths.ImagePreviews)
                    .EnumerateFiles()
                    .OrderByDescending(file => file.LastWriteTimeUtc)
                    .ToArray();
                long retained = 0;
                foreach (var file in files)
                {
                    retained += file.Length;
                    if (file.LastWriteTimeUtc < DateTime.UtcNow.AddDays(-30) || retained > MaxCacheBytes)
                    {
                        try { file.Delete(); } catch { }
                    }
                }
            }
            catch (Exception ex) { Log.Debug(ex, "清理编辑器图片预览缓存失败"); }
        });
    }
}
