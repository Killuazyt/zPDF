using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;

namespace ZPdf;

public sealed class ReaderWindow : Window
{
    private const string Host = "reader.zpdf.invalid";
    private const string Origin = "https://" + Host;
    private const string Home = Origin + "/index.html";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly WebView2 browser = new() { AllowExternalDrop = true };
    private readonly OcrService ocr = new();
    private readonly TranslationService translators = new();
    private readonly CancellationTokenSource lifetime = new();
    private CancellationTokenSource documentLife = new();
    private CancellationTokenSource? pendingTranslation;
    private Document? document;
    private int openVersion;
    private string? launchPath;

    private sealed record Document(string Path, string Fingerprint, FileStream Stream);

    public ReaderWindow(string? path)
    {
        launchPath = path;
        Width = 1180;
        Height = 850;
        MinWidth = 700;
        MinHeight = 480;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        Title = "zPDF";
        Content = browser;
        Loaded += Initialize;
        Closed += (_, _) =>
        {
            lifetime.Cancel();
            documentLife.Cancel();
            document?.Stream.Dispose();
            browser.Dispose();
        };
    }

    private async void Initialize(object sender, RoutedEventArgs e)
    {
        try
        {
            var assets = Path.Combine(AppContext.BaseDirectory, "web");
            if (!File.Exists(Path.Combine(assets, "index.html")))
                throw new IOException("缺少阅读器资源，请重新构建或安装。");
            var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "zPDF", "WebView2");
            var env = await CoreWebView2Environment.CreateAsync(null, profile);
            await browser.EnsureCoreWebView2Async(env);
            var core = browser.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.SetVirtualHostNameToFolderMapping(Host, assets, CoreWebView2HostResourceAccessKind.Deny);
            core.NavigationStarting += (_, args) => args.Cancel = args.Uri != Home;
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.PermissionRequested += (_, args) => args.State = CoreWebView2PermissionState.Deny;
            core.WebMessageReceived += OnMessage;
            core.Navigate(Home);
        }
        catch (Exception ex)
        {
            if (lifetime.IsCancellationRequested) return;
            var reason = ex is WebView2RuntimeNotFoundException ? "请安装 Microsoft Edge WebView2 Evergreen Runtime。" : ex.Message;
            MessageBox.Show(this, reason, "zPDF 启动失败", MessageBoxButton.OK, MessageBoxImage.Error);
            Close();
        }
    }

    private Document SelectedBook(JsonElement payload) =>
        document is { } current && Value(payload, "fingerprint") == current.Fingerprint
            ? current : throw new InvalidOperationException("文档已切换，请重新选择。");

    private async Task<object> ReadBookAsync(JsonElement payload)
    {
        var book = SelectedBook(payload);
        var begin = payload.GetProperty("begin").GetInt64();
        var end = payload.GetProperty("end").GetInt64();
        if (begin < 0 || end <= begin || end > book.Stream.Length || end - begin > 512 * 1024)
            throw new IOException("PDF 请求的字节范围无效。");
        var bytes = new byte[(int)(end - begin)];
        var ct = documentLife.Token;
        int count = 0;
        while (count < bytes.Length)
        {
            var read = await RandomAccess.ReadAsync(book.Stream.SafeFileHandle, bytes.AsMemory(count), begin + count, ct);
            if (read == 0) throw new EndOfStreamException("文件内容不完整，请重新打开。");
            count += read;
        }
        // System.Text.Json serializes a byte array as base64.
        return new { base64 = bytes };
    }

    private async Task OpenAsync(string path)
    {
        var version = ++openVersion;
        var file = Path.GetFullPath(path);
        if (!File.Exists(file) || !Path.GetExtension(file).Equals(".pdf", StringComparison.OrdinalIgnoreCase))
            throw new IOException("请选择可以读取的 PDF 文件。");
        var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.Asynchronous);
        try
        {
            if (input.Length == 0) throw new IOException("文件为空。");
            var fingerprint = Convert.ToHexString(await SHA256.HashDataAsync(input, lifetime.Token));
            if (version != openVersion || lifetime.IsCancellationRequested) return;
            documentLife.Cancel();
            documentLife.Dispose();
            documentLife = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
            pendingTranslation?.Cancel();
            document?.Stream.Dispose();
            document = new Document(file, fingerprint, input);
        }
        finally { if (document?.Stream != input) input.Dispose(); }
        var name = Path.GetFileName(file);
        Title = name + " · zPDF";
        Post(new { @event = "document", data = new { name, fingerprint = document.Fingerprint, length = input.Length } });
    }

    private void Post(object value)
    {
        if (!lifetime.IsCancellationRequested)
            browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(value, Json));
    }

    private static string? Value(JsonElement data, string name) =>
        data.ValueKind == JsonValueKind.Object && data.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString() : null;

    private async void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (e.Source != Home || lifetime.IsCancellationRequested) return;
        JsonElement? id = null;
        try
        {
            using var msg = JsonDocument.Parse(e.WebMessageAsJson);
            var req = msg.RootElement;
            if (req.ValueKind == JsonValueKind.String && req.GetString() == "drop")
            {
                if (e.AdditionalObjects?.FirstOrDefault() is not CoreWebView2File file || string.IsNullOrWhiteSpace(file.Path))
                    throw new IOException("未收到本地 PDF 文件，请从资源管理器拖入或使用“打开文件”。");
                await OpenAsync(file.Path);
                return;
            }
            id = req.GetProperty("id").Clone();
            req.TryGetProperty("payload", out var payload);
            object? result = null;
            switch (req.GetProperty("type").GetString())
            {
                case "ready":
                    if (launchPath is { } initial)
                    {
                        launchPath = null;
                        await OpenAsync(initial);
                    }
                    break;
                case "open":
                    var dialog = new OpenFileDialog { Filter = "PDF 文档 (*.pdf)|*.pdf", Title = "打开一本书" };
                    // A native modal dialog starts its own message loop. Let WebView2 return
                    // from this callback before opening the picker on the WPF dispatcher.
                    if (await Dispatcher.InvokeAsync(() => dialog.ShowDialog(this)) == true)
                        await OpenAsync(dialog.FileName);
                    break;
                case "book/read":
                    result = await ReadBookAsync(payload);
                    break;
                case "settings/get":
                    result = translators.GetSettings(Value(payload, "provider"));
                    break;
                case "settings/save":
                    translators.SaveSettings(payload);
                    result = translators.GetSettings();
                    break;
                case "settings/test":
                    result = new { text = await translators.TestAsync(lifetime.Token) };
                    break;
                case "translate":
                    pendingTranslation?.Cancel();
                    using (var request = CancellationTokenSource.CreateLinkedTokenSource(documentLife.Token))
                    {
                        pendingTranslation = request;
                        try { result = new { text = await translators.TranslateAsync(Value(payload, "text") ?? "", Value(payload, "target"), request.Token) }; }
                        finally { if (ReferenceEquals(pendingTranslation, request)) pendingTranslation = null; }
                    }
                    break;
                case "ocr":
                    var book = SelectedBook(payload);
                    var region = payload.TryGetProperty("region", out var rect) ? rect.Deserialize<OcrRegion>(Json) : null;
                    result = await ocr.RecognizeAsync(book.Path, book.Fingerprint, payload.GetProperty("page").GetInt32(),
                        Value(payload, "language") ?? "auto", region, documentLife.Token);
                    break;
                default:
                    throw new InvalidOperationException("无法识别阅读器请求。");
            }
            Post(new { id, ok = true, result });
        }
        catch (Exception ex)
        {
            var error = ex is OperationCanceledException ? "请求已取消。" : ex.Message;
            if (id.HasValue) Post(new { id, ok = false, error });
            else Post(new { @event = "error", data = new { message = error } });
        }
    }
}
