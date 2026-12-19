using System.Security.Cryptography;
using System.Text;
using Mica.Models;
using Serilog;
using Windows.Graphics.Imaging;

namespace Mica.Services;

// 封面独立于笔记目录和用户原图。所有转码先写临时文件，表单确认后才安装受管副本。
internal static class NotebookCoverService
{
    internal const uint WorkingMaxEdge = 4096;
    internal const uint DisplayMaxEdge = 1024;
    private static string Root => Path.Combine(AppPaths.Data, "NotebookCovers");
    internal sealed record WorkingImage(string Path, uint Width, uint Height);
    internal sealed record Files(string Display, string Source, NotebookCoverCrop Crop);

    internal sealed class Draft : IDisposable
    {
        internal string DirectoryPath { get; } = Path.Combine(Path.GetTempPath(), "MicaNotebookCover-" + Guid.NewGuid().ToString("N"));
        internal string NewFile() { Directory.CreateDirectory(DirectoryPath); return Path.Combine(DirectoryPath, Guid.NewGuid().ToString("N") + ".png"); }
        public void Dispose()
        {
            // 只清理由本次表单创建的文件；不递归、不跟随外部目录。
            try { if (Directory.Exists(DirectoryPath)) { foreach (var path in Directory.EnumerateFiles(DirectoryPath)) File.Delete(path); Directory.Delete(DirectoryPath); } }
            catch (Exception ex) { Log.Debug(ex, "Could not remove notebook cover draft"); }
        }
    }

    internal static Task<WorkingImage> PrepareAsync(string path, Draft draft, CancellationToken ct) => Task.Run(async () =>
    {
        using var file = File.OpenRead(path);
        using var input = file.AsRandomAccessStream();
        var decoder = await BitmapDecoder.CreateAsync(input).AsTask(ct);
        if (decoder.PixelWidth == 0 || decoder.PixelHeight == 0) throw new IOException("图片尺寸无效。");
        var ratio = Math.Min(1, (double)WorkingMaxEdge / Math.Max(decoder.PixelWidth, decoder.PixelHeight));
        var transform = new BitmapTransform
        {
            ScaledWidth = Math.Max(1u, (uint)Math.Round(decoder.PixelWidth * ratio)),
            ScaledHeight = Math.Max(1u, (uint)Math.Round(decoder.PixelHeight * ratio)),
            InterpolationMode = BitmapInterpolationMode.Fant,
        };
        // 缩放请求直接交给解码器，避免应用先分配全尺寸像素；EXIF 方向只在此烘焙一次。
        using var bitmap = await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
            transform, ExifOrientationMode.RespectExifOrientation, ColorManagementMode.ColorManageToSRgb).AsTask(ct);
        var target = draft.NewFile();
        await EncodeAsync(bitmap, target, null, ct);
        return new WorkingImage(target, (uint)bitmap.PixelWidth, (uint)bitmap.PixelHeight);
    }, ct);

    internal static BitmapBounds Bounds(uint width, uint height, NotebookCoverCrop crop)
    {
        var zoom = double.IsFinite(crop.Zoom) ? Math.Clamp(crop.Zoom, 1, Math.Max(width, height)) : 1;
        var side = Math.Max(1u, (uint)Math.Round(Math.Min(width, height) / zoom));
        var x = double.IsFinite(crop.X) ? crop.X : 0.5;
        var y = double.IsFinite(crop.Y) ? crop.Y : 0.5;
        return new BitmapBounds { Width = side, Height = side,
            X = (uint)Math.Clamp(Math.Round(x * width - side / 2d), 0, width - side),
            Y = (uint)Math.Clamp(Math.Round(y * height - side / 2d), 0, height - side) };
    }

    internal static Task<string> RenderAsync(WorkingImage source, NotebookCoverCrop crop, Draft draft, CancellationToken ct) => Task.Run(async () =>
    {
        using var file = File.OpenRead(source.Path);
        using var input = file.AsRandomAccessStream();
        var decoder = await BitmapDecoder.CreateAsync(input).AsTask(ct);
        var bounds = Bounds(decoder.PixelWidth, decoder.PixelHeight, crop);
        using var bitmap = await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
            new BitmapTransform { Bounds = bounds }, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage).AsTask(ct);
        var target = draft.NewFile();
        await EncodeAsync(bitmap, target, Math.Min(DisplayMaxEdge, bounds.Width), ct);
        return target;
    }, ct);

    private static async Task EncodeAsync(SoftwareBitmap bitmap, string target, uint? edge, CancellationToken ct)
    {
        using var file = new FileStream(target, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
        using var output = file.AsRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, output).AsTask(ct);
        encoder.SetSoftwareBitmap(bitmap);
        if (edge is { } size)
        {
            encoder.BitmapTransform.ScaledWidth = size;
            encoder.BitmapTransform.ScaledHeight = size;
            encoder.BitmapTransform.InterpolationMode = BitmapInterpolationMode.Fant;
        }
        encoder.IsThumbnailGenerated = false;
        await encoder.FlushAsync().AsTask(ct);
    }

    internal static async Task<Files> InstallAsync(string id, string display, string source, NotebookCoverCrop crop, CancellationToken ct)
    {
        var folder = Path.Combine(Root, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id))));
        Directory.CreateDirectory(folder);
        var revision = Guid.NewGuid().ToString("N");
        var files = new Files(Path.Combine(folder, revision + "-display.png"), Path.Combine(folder, revision + "-source.png"), crop);
        try
        {
            await CopyAsync(source, files.Source, ct);
            await CopyAsync(display, files.Display, ct);
            return files;
        }
        catch { Cleanup([files.Source, files.Display], []); throw; }
    }

    private static async Task CopyAsync(string source, string target, CancellationToken ct)
    {
        await using var input = File.OpenRead(source);
        await using var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        await input.CopyToAsync(output, ct);
    }

    // 仅在设置成功保存后调用；旧的用户原图和导出目录始终不删除。
    internal static void Cleanup(IEnumerable<string?> candidates, IEnumerable<Notebook> notebooks)
    {
        var references = notebooks.SelectMany(n => new[] { n.CoverImagePath, n.CoverSourcePath }).Where(p => p is not null).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var candidate in candidates.Where(p => !string.IsNullOrWhiteSpace(p)).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            try
            {
                var path = Path.GetFullPath(candidate!);
                if (path.StartsWith(Path.GetFullPath(Root) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                    && !references.Contains(path) && Path.GetExtension(path) == ".png") File.Delete(path);
            }
            catch (Exception ex) { Log.Debug(ex, "Could not remove unused notebook cover"); }
        }
    }
}
