using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Windows.Data.Pdf;
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage;
using Windows.Storage.Streams;

namespace ZPdf;

public sealed record OcrRegion(double X, double Y, double Width, double Height);

public sealed class OcrService
{
    private const int LongEdge = 2400;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly string cacheRoot;

    public OcrService(string? cacheDirectory = null)
    {
        cacheRoot = cacheDirectory ?? Path.Combine(Environment.GetFolderPath(
            Environment.SpecialFolder.LocalApplicationData), "zPDF", "ocr-cache", "v1");
    }

    public async Task<object> RecognizeAsync(string path, string fingerprint, int page, string language,
        OcrRegion? region, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (page < 1) throw new ArgumentOutOfRangeException(nameof(page));
        var (primary, englishFallback) = SelectLanguages(language);
        var info = new FileInfo(path);
        var id = $"{info.FullName}\n{info.Length}\n{info.LastWriteTimeUtc.Ticks}\n{fingerprint}";
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)));
        var cache = Path.Combine(cacheRoot, key, $"{page}-{primary.LanguageTag}-{englishFallback?.LanguageTag}.json");
        if (region is null && await ReadCacheAsync(cache, ct) is { } cached)
            return cached;

        var file = await StorageFile.GetFileFromPathAsync(info.FullName).AsTask(ct);
        using var source = await file.OpenReadAsync().AsTask(ct);
        var pdf = await PdfDocument.LoadFromStreamAsync(source).AsTask(ct);
        if (page > pdf.PageCount) throw new ArgumentOutOfRangeException(nameof(page));
        using var pdfPage = pdf.GetPage((uint)(page - 1));
        using var stream = new InMemoryRandomAccessStream();
        var options = new PdfPageRenderOptions();
        // Setting one edge preserves the visible crop box and intrinsic PDF rotation.
        if (pdfPage.Size.Width >= pdfPage.Size.Height)
            options.DestinationWidth = LongEdge;
        else
            options.DestinationHeight = LongEdge;
        await pdfPage.RenderToStreamAsync(stream, options).AsTask(ct);
        stream.Seek(0);
        var decoder = await BitmapDecoder.CreateAsync(stream).AsTask(ct);
        // Some display configurations scale the requested PDF render size by their DPI.
        // Use the decoded pixel dimensions and cap the image passed to Windows OCR.
        var limit = Math.Min((uint)LongEdge, OcrEngine.MaxImageDimension);
        var scale = Math.Min(1, (double)limit / Math.Max(decoder.PixelWidth, decoder.PixelHeight));
        var width = (uint)Math.Max(1, Math.Round(decoder.PixelWidth * scale));
        var height = (uint)Math.Max(1, Math.Round(decoder.PixelHeight * scale));
        var crop = GetCrop(region, width, height);
        var transform = new BitmapTransform { ScaledWidth = width, ScaledHeight = height, Bounds = crop };
        using var bitmap = await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore,
            transform, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage).AsTask(ct);
        var result = await ReadTextAsync(primary, bitmap, ct);
        if (englishFallback != null && LooksEnglish(result.Text))
            result = await ReadTextAsync(englishFallback, bitmap, ct);

        var angle = (result.TextAngle ?? 0) * Math.PI / 180;
        var lines = result.Lines.Select(line => new
        {
            words = line.Words.Select(word => MapWord(word, crop, Math.Cos(angle), Math.Sin(angle)))
                .Where(word => word.width > 0 && word.height > 0).ToArray()
        }).Where(line => line.words.Length > 0).ToArray();
        var output = JsonSerializer.SerializeToElement(new { width, height, lines }, Json);
        if (region is null) await SaveCacheAsync(cache, output, ct);
        return output;
    }

    private static (Language Primary, Language? Fallback) SelectLanguages(string language)
    {
        var installed = OcrEngine.AvailableRecognizerLanguages;
        var zh = installed.FirstOrDefault(l => l.LanguageTag.StartsWith("zh-Hans", StringComparison.OrdinalIgnoreCase))
            ?? installed.FirstOrDefault(l => l.LanguageTag.StartsWith("zh", StringComparison.OrdinalIgnoreCase));
        var en = installed.FirstOrDefault(l => l.LanguageTag.StartsWith("en-", StringComparison.OrdinalIgnoreCase));
        var tag = language?.Trim().ToLowerInvariant();
        Language? selected = tag switch
        {
            null or "" or "auto" => zh ?? en ?? installed.FirstOrDefault(),
            "en" or "en-us" => en,
            "zh" or "zh-cn" or "zh-hans" or "zh-hans-cn" => zh,
            _ => installed.FirstOrDefault(l => string.Equals(l.LanguageTag, tag, StringComparison.OrdinalIgnoreCase))
        };
        if (selected is null)
            throw new InvalidOperationException($"Windows 缺少所选 OCR 语言（{language}）。请在“设置 → 时间和语言 → 语言”中添加该语言及其文字识别功能，然后重新识别。");
        return (selected, (tag is null or "" or "auto") && zh != null ? en : null);
    }

    private static async Task<OcrResult> ReadTextAsync(Language language, SoftwareBitmap bitmap, CancellationToken ct)
    {
        var engine = OcrEngine.TryCreateFromLanguage(language)
            ?? throw new InvalidOperationException($"Windows 无法加载 {language.DisplayName} 文字识别语言包。");
        return await engine.RecognizeAsync(bitmap).AsTask(ct);
    }

    private static bool LooksEnglish(string text)
    {
        int han = 0, latin = 0;
        foreach (var c in text)
        {
            if (c is >= '\u3400' and <= '\u9fff') han++;
            else if (char.IsAsciiLetter(c)) latin++;
        }
        // The Chinese model can read both scripts, but sometimes mistakes a Latin glyph for Han.
        return han == 0 || latin > 8 * han;
    }

    private static BitmapBounds GetCrop(OcrRegion? region, uint width, uint height)
    {
        if (region is null) return new BitmapBounds { Width = width, Height = height };
        var (x, y, w, h) = region;
        if (!double.IsFinite(x + w) || !double.IsFinite(y + h) || w <= 0 || h <= 0)
            throw new ArgumentException("请选择有效的识别区域。");
        var left = (uint)Math.Floor(Math.Clamp(x, 0, 1) * width);
        var top = (uint)Math.Floor(Math.Clamp(y, 0, 1) * height);
        var right = (uint)Math.Ceiling(Math.Clamp(x + w, 0, 1) * width);
        var bottom = (uint)Math.Ceiling(Math.Clamp(y + h, 0, 1) * height);
        if (right <= left || bottom <= top) throw new ArgumentException("选区位于页面之外。");
        return new BitmapBounds { X = left, Y = top, Width = right - left, Height = bottom - top };
    }

    private sealed record Word(string text, double x, double y, double width, double height);

    private static Word MapWord(OcrWord word, BitmapBounds crop, double cos, double sin)
    {
        // Windows reports deskewed rectangles. Rotate about the crop centre to restore
        // their original image positions before adding the crop's offset on the page.
        Rect box = word.BoundingRect;
        var cx = crop.Width / 2d;
        var cy = crop.Height / 2d;
        var dx = box.X + box.Width / 2 - cx;
        var dy = box.Y + box.Height / 2 - cy;
        var x = cx + dx * cos - dy * sin;
        var y = cy + dx * sin + dy * cos;
        var rx = (box.Width * Math.Abs(cos) + box.Height * Math.Abs(sin)) / 2;
        var ry = (box.Width * Math.Abs(sin) + box.Height * Math.Abs(cos)) / 2;
        var left = Math.Clamp(x - rx, 0, crop.Width);
        var top = Math.Clamp(y - ry, 0, crop.Height);
        return new Word(word.Text, crop.X + left, crop.Y + top,
            Math.Clamp(x + rx, 0, crop.Width) - left, Math.Clamp(y + ry, 0, crop.Height) - top);
    }

    private static async Task<JsonElement?> ReadCacheAsync(string path, CancellationToken ct)
    {
        try
        {
            using var file = File.OpenRead(path);
            var data = await JsonSerializer.DeserializeAsync<JsonElement>(file, Json, ct);
            if (data.ValueKind == JsonValueKind.Object &&
                data.TryGetProperty("width", out var w) && w.TryGetUInt32(out var width) && width > 0 &&
                data.TryGetProperty("height", out var h) && h.TryGetUInt32(out var height) && height > 0 &&
                data.TryGetProperty("lines", out var lines) && lines.ValueKind == JsonValueKind.Array)
                return data;
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException or InvalidOperationException) { }
        return null;
    }

    private static async Task SaveCacheAsync(string path, JsonElement data, CancellationToken ct)
    {
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await using (var file = File.Create(temporary))
                await JsonSerializer.SerializeAsync(file, data, Json, ct);
            ct.ThrowIfCancellationRequested();
            File.Move(temporary, path, true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        finally
        {
            try { File.Delete(temporary); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }
}
