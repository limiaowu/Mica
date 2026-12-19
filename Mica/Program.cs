using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;

namespace Mica;

// 安装版与 ZIP 共用用户数据，因此同一用户会话共用实例；跨进程仅传绝对路径。
internal static class Program
{
    private static readonly ConcurrentQueue<string[]> Pending = new();
    private static Action? _dispatch;
    internal static bool HasInitialRequest { get; private set; }
    internal static volatile bool Exiting;
    internal static volatile bool Closing;

    [STAThread]
    private static void Main(string[] args)
    {
        // 安装/卸载钩子必须早于单实例转发，不创建窗口或加载编辑器。
        if (args.Length == 2 && args[0] == "--configure-shell" || args.Length == 1 && args[0] == "--unregister-shell")
        {
            try
            {
                if (args[0] == "--configure-shell") Services.ShellIntegrationService.Configure(args[1]);
                else Services.ShellIntegrationService.RemoveOwned();
            }
            catch (Exception ex) { MessageBox(IntPtr.Zero, ex.Message, "Mica 系统集成失败", 0x10); Environment.ExitCode = 1; }
            return;
        }
        var request = Normalize(args);
        HasInitialRequest = request.Length > 0;
        var identity = WindowsIdentity.GetCurrent().User!.Value + ":" + Process.GetCurrentProcess().SessionId;
        var key = "Mica-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity)))[..24];
        using var instance = new Mutex(false, @"Local\" + key, out var first);
        if (!first)
        {
            try
            {
                using var client = new NamedPipeClientStream(".", key, PipeDirection.InOut, PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
                client.Connect(10000);
                if (GetNamedPipeServerProcessId(client.SafePipeHandle, out var owner)) AllowSetForegroundWindow(owner);
                client.ReadMode = PipeTransmissionMode.Byte;
                using var writer = new StreamWriter(client, new UTF8Encoding(false), leaveOpen: true) { AutoFlush = true };
                writer.WriteLine(JsonSerializer.Serialize(request));
                // 等到主实例接收后再退出，避免首启期间丢失请求。
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                var reply = new byte[1];
                if (client.ReadAsync(reply, timeout.Token).AsTask().GetAwaiter().GetResult() != 1 || reply[0] != 1)
                    throw new IOException("Mica 正在退出，请稍后重试。");
            }
            catch (Exception ex) { MessageBox(IntPtr.Zero, ex.Message, "无法打开 Mica", 0x10); }
            return;
        }
        using var installerMutex = new Mutex(false, @"Local\Mica.Running");
        Pending.Enqueue(request);
        _ = Task.Run(() => ListenAsync(key));
        WinRT.ComWrappersSupport.InitializeComWrappers();
        Application.Start(parameters =>
        {
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            _ = new App();
        });
    }

    private static string[] Normalize(string[] args) => args.Select(arg =>
    {
        if (arg is "--workspace" or "--open") return arg;
        try { return Path.GetFullPath(arg); } catch { return ""; }
    }).Where(arg => arg.Length > 0).ToArray();

    internal static void Attach(MainWindow window)
    {
        _dispatch = () => window.DispatcherQueue.TryEnqueue(() =>
        {
            while (Pending.TryDequeue(out var request)) window.EnqueueShellRequest(request);
        });
        _dispatch();
    }

    private static async Task ListenAsync(string key)
    {
        while (!Exiting)
        {
            try
            {
                using var server = new NamedPipeServerStream(key, PipeDirection.InOut, 1,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                await server.WaitForConnectionAsync();
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                // 有界读取，损坏或意外客户端不会无限占用内存。
                var bytes = new List<byte>();
                var buffer = new byte[1];
                while (bytes.Count < 65536 && await server.ReadAsync(buffer, timeout.Token) == 1)
                {
                    if (buffer[0] == 10) break;
                    bytes.Add(buffer[0]);
                }
                var request = JsonSerializer.Deserialize<string[]>(Encoding.UTF8.GetString(bytes.ToArray()));
                if (!Exiting && !Closing && request is { Length: <= 256 })
                {
                    Pending.Enqueue(request);
                    _dispatch?.Invoke();
                    await server.WriteAsync(new byte[] { 1 }, timeout.Token);
                }
            }
            catch (Exception ex) { Debug.WriteLine(ex); }
        }
    }

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern int MessageBox(IntPtr hwnd, string text, string caption, uint type);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint processId);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(uint processId);
}
