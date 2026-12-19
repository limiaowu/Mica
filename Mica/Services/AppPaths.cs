namespace Mica.Services;

internal static class AppPaths
{
    public static string Data => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Mica");
    public static string Logs => Path.Combine(Data, "Logs");
    public static string Updates => Path.Combine(Data, "Updates");
    public static string WebView => Path.Combine(Data, "WebView2");
    public static string ImagePreviews => Path.Combine(Data, "ImagePreviews");
    public static Version Version => typeof(AppPaths).Assembly.GetName().Version ?? new Version(0, 1, 0);
    public static string VersionText => Version.ToString(3);
}
