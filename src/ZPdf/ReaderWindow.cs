using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Windows;
using System.Windows.Media.Imaging;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;

namespace ZPdf;

public sealed partial class ReaderWindow : Window
{
    private const string Host = "reader.zpdf.invalid";
    private const string Origin = "https://" + Host;
    private const string Home = Origin + "/index.html";
    private const string BookFilter = "图书 (*.pdf;*.epub;*.txt;*.mobi;*.azw3)|*.pdf;*.epub;*.txt;*.mobi;*.azw3";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly WebView2 browser = new() { AllowExternalDrop = true };
    private readonly OcrService ocr;
    private readonly TranslationService translators;
    private readonly QaService questions;
    private readonly ReadingLibrary library;
    private readonly string browserProfile;
    private readonly Func<FileDialog, string[]> chooseFiles;
    private readonly CancellationTokenSource lifetime = new();
    private CancellationTokenSource documentLife = new();
    private Document? document;
    private sealed record Question(string Id, CancellationTokenSource Stop);
    private Question? activeQuestion;
    private CancellationTokenSource? locating;
    private int openVersion;
    private string? launchPath;

    private sealed record Document(string Path, string Fingerprint, string Format, FileStream Stream)
    {
        public bool Parsed { get; set; }
        public bool TranslationEnabled { get; set; }
    }

    public ReaderWindow(string? path) : this(path,
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "zPDF", "WebView2"),
        new(), new(), new(), new()) { }

    internal ReaderWindow(string? path, string profile, ReadingLibrary library, OcrService ocr,
        TranslationService translators, QaService questions, Func<FileDialog, string[]>? picker = null)
    {
        browserProfile = profile;
        this.library = library;
        this.ocr = ocr;
        this.translators = translators;
        this.questions = questions;
        chooseFiles = picker ?? (dialog => dialog.ShowDialog(this) == true ? dialog.FileNames : []);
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
            var env = await CoreWebView2Environment.CreateAsync(null, browserProfile);
            await browser.EnsureCoreWebView2Async(env);
            var core = browser.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.SetVirtualHostNameToFolderMapping(Host, assets, CoreWebView2HostResourceAccessKind.Deny);
            core.NavigationStarting += (_, args) => args.Cancel = args.Uri != Home;
            core.FrameNavigationStarting += (_, args) => args.Cancel = !IsBookFrame(args.Uri);
            // PDF.js and the ebook renderer run offline. Cloud translation uses the native client.
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
                CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += (_, args) =>
            {
                if (!IsBundledResource(args.Request.Uri))
                    args.Response = env.CreateWebResourceResponse(null, 403, "Offline reader", "");
            };
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.DownloadStarting += (_, args) => args.Cancel = true;
            core.LaunchingExternalUriScheme += (_, args) => args.Cancel = true;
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

    private static bool IsBookFrame(string url) => url is "about:blank" or "about:srcdoc"
        || url.StartsWith("blob:" + Origin + "/", StringComparison.Ordinal);

    private static bool IsBundledResource(string url) => url.StartsWith(Origin + "/", StringComparison.Ordinal)
        || url.StartsWith("data:", StringComparison.Ordinal) || IsBookFrame(url);

    private Document SelectedBook(JsonElement payload) =>
        document is { } current && Value(payload, "fingerprint") == current.Fingerprint
            ? current : throw new InvalidOperationException("文档已切换，请重新选择。");

    private async Task<object> ReadBookAsync(JsonElement payload)
    {
        var book = SelectedBook(payload);
        var begin = payload.GetProperty("begin").GetInt64();
        var end = payload.GetProperty("end").GetInt64();
        if (begin < 0 || end <= begin || end > book.Stream.Length || end - begin > 512 * 1024)
            throw new IOException("图书请求的字节范围无效。");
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

    private void ReleaseDocument()
    {
        activeQuestion = null;
        documentLife.Cancel();
        documentLife.Dispose();
        documentLife = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        document?.Stream.Dispose();
        document = null;
    }

    private async Task OpenAsync(string path, string? expectedId = null)
    {
        var version = ++openVersion;
        var file = Path.GetFullPath(path);
        var format = Path.GetExtension(file).TrimStart('.').ToLowerInvariant();
        if (format is not ("pdf" or "epub" or "txt" or "mobi" or "azw3") || !File.Exists(file))
            throw new IOException("请选择可以读取的 PDF、EPUB、TXT、MOBI 或 AZW3 文件。");
        var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.Asynchronous);
        try
        {
            if (input.Length == 0) throw new IOException("文件为空。");
            var fingerprint = Convert.ToHexString(await SHA256.HashDataAsync(input, lifetime.Token));
            if (version != openVersion || lifetime.IsCancellationRequested) return;
            if (expectedId is not null && fingerprint != expectedId)
                throw new InvalidDataException("文件内容与记录的书籍不同，请重新选择原书。");
            var enabled = library.IsTranslationEnabled(fingerprint);
            pendingBackup = null;
            locating?.Cancel();
            ReleaseDocument();
            document = new Document(file, fingerprint, format, input) { TranslationEnabled = enabled };
        }
        finally { if (document?.Stream != input) input.Dispose(); }
        var name = Path.GetFileName(file);
        Title = name + " · zPDF";
        Post(new { @event = "document", data = new { name, fingerprint = document.Fingerprint, format,
            length = input.Length, translationEnabled = document.TranslationEnabled } });
    }

    private async Task<string?> PickBookAsync(string title)
    {
        var dialog = new OpenFileDialog { Filter = BookFilter, Title = title };
        // WebView2's callback must unwind before entering the native modal loop.
        return await Dispatcher.InvokeAsync(() => chooseFiles(dialog).FirstOrDefault());
    }

    private async Task<object?> LocateBooksAsync()
    {
        if (document is not null || locating is not null) throw new InvalidOperationException("请在书架中定位图书。");
        using var operation = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        locating = operation;
        try
        {
            var dialog = new OpenFileDialog { Title = "选择需要重新定位的图书原件（可多选）", Filter = BookFilter, Multiselect = true };
            var paths = await Dispatcher.InvokeAsync(() => chooseFiles(dialog));
            if (paths.Length == 0) return null;
            return await Task.Run(() => library.LocateAsync(paths, operation.Token), operation.Token);
        }
        finally { locating = null; }
    }

    private async Task<bool> ExportNotesAsync(JsonElement payload)
    {
        var book = SelectedBook(payload);
        var text = Value(payload, "text");
        if (!book.Parsed || string.IsNullOrWhiteSpace(text)) throw new InvalidOperationException("没有可导出的批注。");
        var stem = Path.GetFileNameWithoutExtension(book.Path);
        if (stem.Length > 100) stem = stem[..(char.IsHighSurrogate(stem[99]) ? 99 : 100)];
        var dialog = new SaveFileDialog
        {
            Title = "导出书签与批注", Filter = "Markdown 文档 (*.md)|*.md",
            FileName = stem + " - 阅读笔记.md", DefaultExt = ".md", OverwritePrompt = true
        };
        var destination = await Dispatcher.InvokeAsync(() => chooseFiles(dialog).FirstOrDefault());
        if (destination is null) return false;
        if (!Path.GetExtension(destination).Equals(".md", StringComparison.OrdinalIgnoreCase))
            throw new IOException("请选择以 .md 结尾的文件名。");
        // Write alongside the destination so a failed export leaves the old file intact.
        var temporary = Path.Combine(Path.GetDirectoryName(destination)!, $".zpdf-{Guid.NewGuid():N}.tmp");
        try
        {
            await File.WriteAllTextAsync(temporary, text, lifetime.Token);
            File.Move(temporary, destination, true);
            return true;
        }
        finally { File.Delete(temporary); }
    }

    private void Post(object value)
    {
        if (!lifetime.IsCancellationRequested)
            browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(value, Json));
    }

    private static string? Value(JsonElement data, string name) =>
        data.ValueKind == JsonValueKind.Object && data.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString() : null;

    private async Task<object> AskAsync(JsonElement payload)
    {
        var book = SelectedBook(payload);
        if (!book.Parsed) throw new InvalidOperationException("请等待图书打开后再提问。");
        if (activeQuestion != null) throw new InvalidOperationException("已有回答正在生成，请先停止。");
        var requestId = Value(payload, "requestId") ?? "";
        if (!Guid.TryParseExact(requestId, "D", out _)) throw new ArgumentException("无效的问答请求。");
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(documentLife.Token);
        var request = activeQuestion = new Question(requestId, stop);
        try
        {
            var answer = await questions.AskAsync(payload, piece => Dispatcher.InvokeAsync(() =>
            {
                if (!stop.IsCancellationRequested && document == book && activeQuestion == request)
                    Post(new { @event = "qa/delta", data = new { requestId, book.Fingerprint, text = piece } });
            }).Task, stop.Token);
            stop.Token.ThrowIfCancellationRequested();
            if (document != book || activeQuestion != request) throw new OperationCanceledException();
            return new { text = answer };
        }
        finally { if (activeQuestion == request) activeQuestion = null; }
    }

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
                    throw new IOException("未收到本地图书，请从资源管理器拖入或使用“打开文件”。");
                await OpenAsync(file.Path);
                return;
            }
            id = req.GetProperty("id").Clone();
            req.TryGetProperty("payload", out var payload);
            object? result = null;
            var method = req.GetProperty("type").GetString();
            switch (method)
            {
                case "ready":
                    if (launchPath is { } initial)
                    {
                        launchPath = null;
                        await OpenAsync(initial);
                    }
                    break;
                case "open":
                    if (await PickBookAsync("打开一本书") is { } path) await OpenAsync(path);
                    break;
                case "app/check-update":
                    result = await ReleaseUpdates.CheckAsync(lifetime.Token);
                    break;
                case "app/releases":
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(
                        "https://github.com/Killuazyt/zPDF/releases/latest") { UseShellExecute = true })?.Dispose();
                    break;
                case "book/read":
                    result = await ReadBookAsync(payload);
                    break;
                case "notes/export":
                    result = new { saved = await ExportNotesAsync(payload) };
                    break;
                case "backup/save":
                case "backup/open":
                case "backup/restore":
                case "backup/cancel":
                    result = await BackupAsync(method, payload);
                    break;
                case "book/parsed":
                    var parsed = SelectedBook(payload);
                    if (!parsed.Parsed)
                    {
                        string title = Label(payload, "title") ?? Path.GetFileName(parsed.Path);
                        library.Opened(parsed.Fingerprint, parsed.Path, title, parsed.Format, Label(payload, "position"));
                        parsed.Parsed = true;
                    }
                    result = new { hasCover = library.HasCover(parsed.Fingerprint) };
                    break;
                case "book/cover":
                    var coverBook = SelectedBook(payload);
                    if (!coverBook.Parsed) throw new InvalidOperationException("请在图书打开后保存封面。");
                    var encoded = Value(payload, "base64");
                    if (encoded is null || encoded.Length > (ReadingLibrary.MaxCoverBytes + 2) / 3 * 4)
                        throw new IOException("封面缩略图过大。");
                    var jpeg = Convert.FromBase64String(encoded);
                    using (var stream = new MemoryStream(jpeg))
                    {
                        var decoder = new JpegBitmapDecoder(stream, BitmapCreateOptions.DelayCreation, BitmapCacheOption.None);
                        var frame = decoder.Frames[0];
                        if (frame.PixelWidth is < 1 or > 1024 || frame.PixelHeight is < 1 or > 1024)
                            throw new IOException("封面尺寸超出范围。");
                    }
                    library.SaveCover(coverBook.Fingerprint, jpeg);
                    break;
                case "recent/cover":
                    var cover = library.ReadCover(Value(payload, "id") ?? "");
                    result = cover is null ? null : new { base64 = cover };
                    break;
                case "book/progress":
                    var active = SelectedBook(payload);
                    if (active.Parsed && Label(payload, "position") is { } position)
                        library.SetPosition(active.Fingerprint, position);
                    break;
                case "book/translation":
                    var selected = SelectedBook(payload);
                    bool enabled = payload.GetProperty("enabled").GetBoolean();
                    if (!enabled)
                    {
                        selected.TranslationEnabled = false;
                        translators.CancelSelection();
                    }
                    library.SetTranslation(selected.Fingerprint, enabled);
                    selected.TranslationEnabled = enabled;
                    break;
                case "book/close":
                    SelectedBook(payload);
                    ++openVersion;
                    ReleaseDocument();
                    Title = "zPDF";
                    break;
                case "recent/list":
                    result = library.Recent().Select(b => new { b.Id, b.Title, b.Format, b.Position, b.LastOpened,
                        missing = !File.Exists(b.Path) }).ToArray();
                    break;
                case "recent/open":
                    var recent = library.Find(Value(payload, "id") ?? "");
                    bool missing = !File.Exists(recent.Path);
                    if (!missing)
                    {
                        try { await OpenAsync(recent.Path, recent.Id); }
                        catch (Exception ex) when (ex is InvalidDataException or FileNotFoundException or DirectoryNotFoundException)
                        { missing = true; }
                    }
                    result = new { missing };
                    break;
                case "recent/locate":
                    var moved = library.Find(Value(payload, "id") ?? "");
                    if (await PickBookAsync("重新定位 · " + moved.Title) is { } newPath)
                        await OpenAsync(newPath, moved.Id);
                    break;
                case "recent/match":
                    result = await LocateBooksAsync();
                    break;
                case "recent/cancel-match":
                    locating?.Cancel();
                    break;
                case "recent/remove":
                    library.Remove(Value(payload, "id") ?? "");
                    break;
                case "recent/clear":
                    library.Clear();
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
                case "qa/profiles":
                    result = questions.Profiles.List();
                    break;
                case "qa/save":
                    result = questions.Profiles.Save(Value(payload, "id"), Value(payload, "name") ?? "", Value(payload, "baseUrl") ?? "",
                        Value(payload, "model") ?? "", Value(payload, "secret"));
                    break;
                case "qa/select":
                    result = questions.Profiles.Select(Value(payload, "id") ?? "");
                    break;
                case "qa/delete":
                    result = questions.Profiles.Delete(Value(payload, "id") ?? "");
                    break;
                case "qa/test":
                    result = new { text = await questions.TestAsync(Value(payload, "id") ?? "", lifetime.Token) };
                    break;
                case "qa/ask":
                    result = await AskAsync(payload);
                    break;
                case "qa/stop":
                    SelectedBook(payload);
                    if (activeQuestion is {} running && running.Id == Value(payload, "requestId"))
                    {
                        activeQuestion = null;
                        running.Stop.Cancel();
                    }
                    break;
                case "translate":
                    var source = SelectedBook(payload);
                    if (!source.Parsed || !source.TranslationEnabled || !library.IsTranslationEnabled(source.Fingerprint))
                        throw new InvalidOperationException("请先为当前图书启用翻译。");
                    var translation = await translators.TranslateSelectionAsync(Value(payload, "text") ?? "",
                        Value(payload, "target"), documentLife.Token);
                    if (document != source || !source.TranslationEnabled || !library.IsTranslationEnabled(source.Fingerprint))
                        throw new OperationCanceledException();
                    result = new { text = translation };
                    break;
                case "ocr/cached-pages":
                case "ocr/corrected-pages":
                case "ocr/correct":
                case "ocr/cached":
                case "ocr/region":
                case "ocr":
                    var book = SelectedBook(payload);
                    if (book.Format != "pdf") throw new InvalidOperationException("本机 OCR 适用于 PDF 页面。");
                    var region = payload.TryGetProperty("region", out var rect) ? rect.Deserialize<OcrRegion>(Json) : null;
                    if (method == "ocr/region" && region is null)
                        throw new ArgumentException("请框选要识别的文字。");
                    var language = Value(payload, "language") ?? "auto";
                    result = method switch
                    {
                        "ocr/corrected-pages" => ocr.CorrectedPages(book.Fingerprint),
                        "ocr/correct" => await ocr.CorrectAsync(book.Path, book.Fingerprint, payload.GetProperty("page").GetInt32(),
                            language, payload.GetProperty("edits").Deserialize<OcrEdit[]>(Json) ?? [],
                            payload.GetProperty("expectedRevision").GetInt32(), documentLife.Token),
                        "ocr/cached-pages" => ocr.CachedPages(book.Path, book.Fingerprint, language),
                        "ocr/cached" => await ocr.CachedAsync(book.Path, book.Fingerprint,
                            payload.GetProperty("page").GetInt32(), language, documentLife.Token),
                        _ => await ocr.RecognizeAsync(book.Path, book.Fingerprint, payload.GetProperty("page").GetInt32(),
                            language, region, documentLife.Token,
                            payload.TryGetProperty("force", out var force) && force.GetBoolean())
                    };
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

    private static string? Label(JsonElement payload, string key)
    {
        var text = Value(payload, key)?.Trim();
        return string.IsNullOrEmpty(text) ? null : text[..Math.Min(512, text.Length)];
    }
}
