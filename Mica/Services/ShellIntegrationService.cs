using Microsoft.Win32;
using System.Runtime.InteropServices;

namespace Mica.Services;

internal static class ShellIntegrationService
{
    private const string Classes = @"Software\Classes\";
    private const string State = @"Software\Mica\Installation";
    private static string Exe => Path.Combine(AppContext.BaseDirectory, "Mica.exe");
    public static bool IsInstalled => string.Equals(Registry.GetValue(@"HKEY_CURRENT_USER\" + State, "Path", null) as string,
        Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory), StringComparison.OrdinalIgnoreCase);

    public static string Options => Registry.GetValue(@"HKEY_CURRENT_USER\" + State, "ShellOptions", "") as string ?? "";

    public static void Configure(string options)
    {
        if (!IsInstalled) throw new InvalidOperationException("请先使用安装向导安装 Mica。");
        RemoveOwned();
        var enabled = options.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToHashSet();
        var command = $"\"{Exe}\" --open \"%1\"";
        // 仅声明打开能力，不修改受 Windows 保护的 UserChoice。
        if (enabled.Contains("associate"))
        {
            Set(Classes + "Mica.Markdown", "", "Markdown 文档");
            Set(Classes + @"Mica.Markdown\DefaultIcon", "", $"\"{Path.Combine(AppContext.BaseDirectory, "Assets", "markdown-document.ico")}\",0");
            Set(Classes + @"Mica.Markdown\shell\open\command", "", command);
            Set(Classes + @".md\OpenWithProgids", "Mica.Markdown", "");
            // 仅为尚无类型名称的扩展补上类型，已有默认类型一律保留。
            using var extension = Registry.ClassesRoot.OpenSubKey(".md");
            if (string.IsNullOrEmpty(extension?.GetValue("") as string)) Set(Classes + ".md", "", "Mica.Markdown");
            Set(@"Software\Mica\Capabilities", "ApplicationName", "Mica");
            Set(@"Software\Mica\Capabilities", "ApplicationDescription", "Markdown 编辑器与笔记管理");
            Set(@"Software\Mica\Capabilities\FileAssociations", ".md", "Mica.Markdown");
            Set(@"Software\RegisteredApplications", "Mica", @"Software\Mica\Capabilities");
        }
        if (enabled.Contains("filemenu"))
            Menu(@"SystemFileAssociations\.md\shell\Mica.Open", "使用 Mica 打开", command);
        if (enabled.Contains("foldermenu"))
        {
            // 附加 \. 避免磁盘根目录的尾部反斜杠吞掉命令行结束引号。
            Menu(@"Directory\shell\Mica.Open", "作为 Mica 工作区打开", $"\"{Exe}\" --workspace \"%1\\.\"");
            Menu(@"Directory\Background\shell\Mica.Open", "在 Mica 中打开此文件夹", $"\"{Exe}\" --workspace \"%V\\.\"");
            Menu(@"DesktopBackground\Shell\Mica.Open", "在 Mica 中打开桌面文件夹",
                $"\"{Exe}\" --workspace \"{Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory)}\"");
        }
        if (enabled.Contains("newmd"))
        {
            // 别的编辑器已注册新建项时复用它，绝不覆盖其模板。
            using var existing = Registry.ClassesRoot.OpenSubKey(@".md\ShellNew");
            if (existing is null)
            {
                Set(Classes + @".md\ShellNew", "NullFile", "");
                Set(Classes + @".md\ShellNew", "ItemName", "Markdown 文档");
                Set(Classes + @".md\ShellNew", "MicaOwner", Exe);
            }
        }
        Set(State, "ShellOptions", options);
        SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero);
    }

    public static void RemoveOwned()
    {
        if (!IsInstalled) return;
        foreach (var path in new[] { "Mica.Markdown", @"SystemFileAssociations\.md\shell\Mica.Open",
            @"Directory\shell\Mica.Open", @"Directory\Background\shell\Mica.Open", @"DesktopBackground\Shell\Mica.Open" })
            Registry.CurrentUser.DeleteSubKeyTree(Classes + path, false);
        using (var key = Registry.CurrentUser.OpenSubKey(Classes + @".md\OpenWithProgids", true)) key?.DeleteValue("Mica.Markdown", false);
        using (var key = Registry.CurrentUser.OpenSubKey(Classes + ".md", true))
            if (key?.GetValue("") as string == "Mica.Markdown") key.DeleteValue("", false);
        using (var key = Registry.CurrentUser.OpenSubKey(@"Software\RegisteredApplications", true)) key?.DeleteValue("Mica", false);
        Registry.CurrentUser.DeleteSubKeyTree(@"Software\Mica\Capabilities", false);
        using (var key = Registry.CurrentUser.OpenSubKey(Classes + @".md\ShellNew", true))
        {
            if (string.Equals(key?.GetValue("MicaOwner") as string, Exe, StringComparison.OrdinalIgnoreCase))
            {
                // 仅撤销仍为本应用写入值的项目，保留后来由其他软件添加的值。
                if (key!.GetValue("NullFile") as string == "") key.DeleteValue("NullFile", false);
                if (key.GetValue("ItemName") as string == "Markdown 文档") key.DeleteValue("ItemName", false);
                key.DeleteValue("MicaOwner", false);
                if (key.ValueCount == 0 && key.SubKeyCount == 0)
                    Registry.CurrentUser.DeleteSubKey(Classes + @".md\ShellNew", false);
            }
        }
        SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero);
    }

    private static void Menu(string key, string title, string command)
    {
        Set(Classes + key, "", title);
        Set(Classes + key, "Icon", Exe);
        Set(Classes + key, "MultiSelectModel", "Document");
        Set(Classes + key + @"\command", "", command);
    }
    private static void Set(string key, string name, string value)
    {
        using var target = Registry.CurrentUser.CreateSubKey(key);
        target.SetValue(name, value);
    }
    [DllImport("shell32.dll")]
    private static extern void SHChangeNotify(uint eventId, uint flags, IntPtr item1, IntPtr item2);
}
