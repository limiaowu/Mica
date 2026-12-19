using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Mica.IPC;
using Mica.IPC.Handlers;
using Mica.Services;
using Serilog;

namespace Mica;

public partial class App : Application
{
    private Window? _window;

    public static IServiceProvider Services { get; private set; } = null!;

    public App()
    {
        InitializeComponent();
        Services = BuildServices();
        // 记录未处理异常但不设 Handled，不能掩盖原生错误。
        UnhandledException += (_, args) =>
        {
            Log.Error(args.Exception, "XAML 未处理异常：{Message}", args.Message);
            Log.CloseAndFlush();
        };
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        var mainWindow = Services.GetRequiredService<MainWindow>();
        _window = mainWindow;
        _window.Activate();

        Program.Attach(mainWindow);
    }

    private static IServiceProvider BuildServices()
    {
        Log.Logger = new LoggerConfiguration()
            .MinimumLevel.Debug()
            .WriteTo.File(Path.Combine(AppPaths.Logs, "mica-.log"), rollingInterval: RollingInterval.Day)
            .WriteTo.Debug()
            .CreateLogger();

        var services = new ServiceCollection();
        services.AddSerilog();
        services.AddSingleton<SettingsService>();
        services.AddSingleton<FileService>();
        services.AddSingleton<DocumentSessionService>();
        services.AddSingleton<NoteChangedHandler>();
        services.AddSingleton<NotebookActivityService>();
        services.AddSingleton<NotebookActivityHandler>();
        services.AddSingleton<NotebookMaintenanceService>();
        services.AddSingleton<IpcRouter>();
        services.AddTransient<NoteSaveHandler>();
        services.AddTransient<ImageSaveHandler>();
        services.AddTransient<ThemeUpdateHandler>();
        services.AddTransient<LogHandler>();
        services.AddSingleton<EditorStatsHandler>();
        services.AddSingleton<EditorSearchHandler>();
        services.AddSingleton<EditorZoomHandler>();
        services.AddSingleton<OutlineHandler>();
        services.AddSingleton<ShortcutHandler>();
        services.AddTransient<OpenExternalHandler>();
        services.AddSingleton<OpenLocalLinkHandler>();
        services.AddSingleton<TableMenuHandler>();
        services.AddSingleton<ImageMenuHandler>();
        services.AddSingleton<CodeLanguageMenuHandler>();
        services.AddSingleton<TextMenuHandler>();
        services.AddSingleton<EditorClipboardHandler>();
        services.AddSingleton<LinkTitleHandler>();
        services.AddSingleton<ImageCropHandler>();
        services.AddSingleton<MainWindow>();
        return services.BuildServiceProvider();
    }
}
