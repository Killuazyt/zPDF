using System.IO;
using System.Runtime.InteropServices.WindowsRuntime;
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

public sealed partial class OcrService
{
    private const uint StandardEdge = 1800;
    private const uint DetailEdge = 3000;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly string cacheRoot;
    private readonly string correctionRoot;
    private readonly SemaphoreSlim rasterGate = new(1, 1);
    private (string Fingerprint, int Page) rasterPage;
    private readonly Dictionary<uint, GrayPage> rasters = [];
    private sealed record GrayPage(byte[] Pixels, int Width, int Height);
    internal int RegionRasterLoads { get; private set; }

    public OcrService(string? cacheDirectory = null)
    {
        cacheRoot = cacheDirectory ?? Path.Combine(Environment.GetFolderPath(
            Environment.SpecialFolder.LocalApplicationData), "zPDF", "ocr-cache");
        correctionRoot = cacheDirectory is null ? Path.Combine(Path.GetDirectoryName(cacheRoot)!, "ocr-corrections")
            : Path.Combine(cacheRoot, "corrections");
    }

    private string PageDirectory(string fingerprint) => Path.Combine(cacheRoot, "v2",
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(fingerprint))));

    private string LegacyDirectory(string path, string fingerprint)
    {
        var info = new FileInfo(path);
        var id = $"{info.FullName}\n{info.Length}\n{info.LastWriteTimeUtc.Ticks}\n{fingerprint}";
        return Path.Combine(cacheRoot, "v1", Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id))));
    }

    private static string LanguageSuffix(Language primary, Language? fallback) =>
        $"-{primary.LanguageTag}-{fallback?.LanguageTag}.json";

    public async Task<JsonElement?> CachedAsync(string path, string fingerprint, int page, string language, CancellationToken ct)
    {
        if (page < 1) throw new ArgumentOutOfRangeException(nameof(page));
        var (primary, fallback) = SelectLanguages(language);
        var corrections = ReadCorrections(fingerprint, page);
        var raw = await RawCacheAsync(path, fingerprint, page, primary, fallback, ct) ?? corrections?.Base;
        return raw is { } data ? ApplyCorrections(data, corrections, null) : null;
    }

    private async Task<JsonElement?> RawCacheAsync(string path, string fingerprint, int page, Language? primary,
        Language? fallback, CancellationToken ct)
    {
        if (primary is null) return null;
        var name = page + LanguageSuffix(primary, fallback);
        return await ReadCacheAsync(Path.Combine(PageDirectory(fingerprint), name), ct)
            ?? await ReadCacheAsync(Path.Combine(LegacyDirectory(path, fingerprint), name), ct);
    }

    public int[] CachedPages(string path, string fingerprint, string language)
    {
        var (primary, fallback) = SelectLanguages(language);
        var pages = CorrectedPages(fingerprint).ToHashSet();
        if (primary is null) return pages.Order().ToArray();
        var suffix = LanguageSuffix(primary, fallback);
        foreach (var folder in new[] { PageDirectory(fingerprint), LegacyDirectory(path, fingerprint) })
        {
            if (!Directory.Exists(folder)) continue;
            foreach (var file in Directory.EnumerateFiles(folder, "*" + suffix))
            {
                var name = Path.GetFileName(file);
                if (name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase) &&
                    int.TryParse(name.AsSpan(0, name.Length - suffix.Length), out var page) && page > 0)
                    pages.Add(page);
            }
        }
        return pages.Order().ToArray();
    }

    public async Task<JsonElement> RecognizeAsync(string path, string fingerprint, int page, string language,
        OcrRegion? region, CancellationToken ct, bool force = false)
    {
        if (!force && region is null && await CachedAsync(path, fingerprint, page, language, ct) is { } cached)
            return cached;
        var raw = await RecognizeRawAsync(path, fingerprint, page, language, region, ct);
        var saved = ReadCorrections(fingerprint, page);
        return ApplyCorrections(raw, saved, region, rawRegion: force && region is not null);
    }

    private async Task<JsonElement> RecognizeRawAsync(string path, string fingerprint, int page, string language,
        OcrRegion? region, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (page < 1) throw new ArgumentOutOfRangeException(nameof(page));
        var (primary, englishFallback) = SelectLanguages(language);
        if (primary is null)
            throw new InvalidOperationException($"Windows 缺少所选 OCR 语言（{language}）。请在“设置 → 时间和语言 → 语言”中添加该语言及其文字识别功能，然后重新识别。");
        var info = new FileInfo(path);
        var cache = Path.Combine(PageDirectory(fingerprint), page + LanguageSuffix(primary, englishFallback));
        Task<(OcrResult Result, uint Width, uint Height, BitmapBounds Crop, int Border, int MissedEdges)> Pass(Language lang, uint edge)
            => RecognizePageAsync(info.FullName, fingerprint, page, lang, region, edge, ct);
        var pass = await Pass(primary, IsEnglish(primary) ? DetailEdge : StandardEdge);
        if (!IsEnglish(primary) && (pass.MissedEdges > 0 || NeedsMoreDetail(pass.Result)))
        {
            var detail = await Pass(primary, DetailEdge);
            if (!string.IsNullOrWhiteSpace(detail.Result.Text) &&
                (pass.MissedEdges == 0 || detail.MissedEdges < pass.MissedEdges)) pass = detail;
        }
        if (englishFallback != null && LooksEnglish(pass.Result.Text))
        {
            var english = await Pass(englishFallback, DetailEdge);
            if (!string.IsNullOrWhiteSpace(english.Result.Text)) pass = english;
        }

        var (result, width, height, crop, border, _) = pass;
        var angle = (result.TextAngle ?? 0) * Math.PI / 180;
        var lines = result.Lines.Select(line => new
        {
            words = line.Words.Select(word => MapWord(word, crop, Math.Cos(angle), Math.Sin(angle), border))
                .Where(word => word.width > 0 && word.height > 0).ToArray()
        }).Where(line => line.words.Length > 0).ToArray();
        var output = JsonSerializer.SerializeToElement(new { width, height, lines }, Json);
        if (region is null) await SaveCacheAsync(cache, output, ct);
        return output;
    }

    private static bool IsEnglish(Language language) =>
        language.LanguageTag.StartsWith("en", StringComparison.OrdinalIgnoreCase);

    private static bool NeedsMoreDetail(OcrResult result)
    {
        var heights = result.Lines.SelectMany(line => line.Words)
            .Where(word => word.Text.Any(char.IsLetterOrDigit)).Select(word => word.BoundingRect.Height).Order().ToArray();
        return heights.Length == 0 || heights[heights.Length / 2] < 18;
    }

    private static async Task<SoftwareBitmap> RenderPageAsync(string path, int number, uint longEdge, CancellationToken ct)
    {
        var file = await StorageFile.GetFileFromPathAsync(path).AsTask(ct);
        using var source = await file.OpenReadAsync().AsTask(ct);
        var pdf = await PdfDocument.LoadFromStreamAsync(source).AsTask(ct);
        if (number > pdf.PageCount) throw new ArgumentOutOfRangeException(nameof(number));
        using var pdfPage = pdf.GetPage((uint)(number - 1));
        using var stream = new InMemoryRandomAccessStream();
        var options = new PdfPageRenderOptions();
        // Setting one edge preserves the visible crop box and intrinsic PDF rotation.
        if (pdfPage.Size.Width >= pdfPage.Size.Height)
            options.DestinationWidth = longEdge;
        else
            options.DestinationHeight = longEdge;
        await pdfPage.RenderToStreamAsync(stream, options).AsTask(ct);
        stream.Seek(0);
        var decoder = await BitmapDecoder.CreateAsync(stream).AsTask(ct);
        // Some display configurations scale the requested PDF render size by their DPI.
        // Use the decoded pixel dimensions and cap the image passed to Windows OCR.
        var limit = Math.Min(longEdge, OcrEngine.MaxImageDimension);
        var scale = Math.Min(1, (double)limit / Math.Max(decoder.PixelWidth, decoder.PixelHeight));
        var width = (uint)Math.Max(1, Math.Round(decoder.PixelWidth * scale));
        var height = (uint)Math.Max(1, Math.Round(decoder.PixelHeight * scale));
        var transform = new BitmapTransform { ScaledWidth = width, ScaledHeight = height };
        var fullPage = await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore,
            transform, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage).AsTask(ct);
        if (fullPage.PixelWidth != width || fullPage.PixelHeight != height)
        {
            fullPage.Dispose();
            throw new InvalidOperationException("页面图像尺寸异常，无法定位识别选区。");
        }
        return fullPage;
    }

    private async Task<GrayPage> RegionRasterAsync(string path, string fingerprint, int number, uint edge, CancellationToken ct)
    {
        await rasterGate.WaitAsync(ct);
        try
        {
            if (rasterPage != (fingerprint,number))
            {
                rasters.Clear(); rasterPage = (fingerprint,number);
            }
            if (rasters.TryGetValue(edge, out var previous)) return previous;
            using var full = await RenderPageAsync(path, number, edge, ct);
            using var gray = SoftwareBitmap.Convert(full, BitmapPixelFormat.Gray8);
            var pixels = new byte[checked(gray.PixelWidth * gray.PixelHeight)];
            gray.CopyToBuffer(pixels.AsBuffer());
            var raster = new GrayPage(pixels, gray.PixelWidth, gray.PixelHeight);
            rasters[edge] = raster;
            RegionRasterLoads++;
            return raster;
        }
        finally { rasterGate.Release(); }
    }

    private async Task<(OcrResult Result, uint Width, uint Height, BitmapBounds Crop, int Border, int MissedEdges)> RecognizePageAsync(
        string path, string fingerprint, int number, Language language, OcrRegion? region, uint edge, CancellationToken ct)
    {
        var raster = region is null ? null : await RegionRasterAsync(path, fingerprint, number, edge, ct);
        using var full = raster is null ? await RenderPageAsync(path, number, edge, ct) : null;
        uint width = (uint)(raster?.Width ?? full!.PixelWidth), height = (uint)(raster?.Height ?? full!.PixelHeight);
        var crop = GetCrop(region, width, height);
        int border = raster is null ? 0 : (int)Math.Min(16u, (OcrEngine.MaxImageDimension - Math.Max(crop.Width, crop.Height)) / 2);
        using var selection = raster is null ? null : await Task.Run(() => CropBitmap(raster, crop, border, ct), ct);
        var bitmap = selection ?? full!;
        // Light smoothing at the higher Latin render scale suppresses jagged edges in scanned serif text.
        // Keep fine CJK strokes intact. Only the pixels used by OCR change.
        using var smoothed = IsEnglish(language) ? await Task.Run(() => SmoothGray(bitmap, ct), ct) : null;
        var result = await ReadTextAsync(language, smoothed ?? bitmap, ct);
        if (raster is not null && !IsEnglish(language) && result.Lines.Count == 2)
            (result, border) = await RetrySplitLineAsync(raster, crop, language, result, border, ct);
        var missed = raster is not null && !IsEnglish(language) ? MissedLineEdges(raster, crop, result, border) : 0;
        return (result, width, height, crop, border, missed);
    }

    // Occasionally Windows places a radical or punctuation mark on a second
    // baseline inside a single printed line. Change the synthetic whitespace
    // around that same crop and accept a single line only if it spans both ends.
    private static async Task<(OcrResult, int)> RetrySplitLineAsync(GrayPage raster, BitmapBounds crop,
        Language language, OcrResult original, int border, CancellationToken ct)
    {
        var boxes = original.Lines.SelectMany(line => line.Words).Select(w => w.BoundingRect).ToArray();
        if (boxes.Length == 0) return (original, border);
        var glyphHeight = boxes.Max(box => box.Height);
        if (glyphHeight < 5 || crop.Height > 1.6*glyphHeight ||
            boxes.Max(box => box.Bottom)-boxes.Min(box => box.Top) >= 1.4*glyphHeight) return (original, border);

        int padding = Math.Min((int)Math.Round(glyphHeight/4),
            (int)(OcrEngine.MaxImageDimension - Math.Max(crop.Width, crop.Height))/2);
        if (padding == border) return (original, border);
        using var image = await Task.Run(() => CropBitmap(raster, crop, padding, ct), ct);
        var retry = await ReadTextAsync(language, image, ct);
        if (retry.Lines.Count != 1 || retry.Lines[0].Words.Count == 0) return (original, border);
        var joined = retry.Lines[0].Words.Select(w => w.BoundingRect);
        if (joined.Min(b => b.Left)-padding > boxes.Min(b => b.Left)-border + glyphHeight*.18 ||
            joined.Max(b => b.Right)-padding < boxes.Max(b => b.Right)-border - glyphHeight*.18) return (original, border);
        return (retry, padding);
    }

    // A single-line crop can contain an entire printed character just outside
    // the engine's first or last word. Retry only when the margin contains ink.
    private static int MissedLineEdges(GrayPage raster, BitmapBounds crop, OcrResult result, int border)
    {
        if (result.Lines.Count != 1 || result.Lines[0].Words.Count == 0) return 0;
        var angle = (result.TextAngle ?? 0) * Math.PI / 180;
        var words = result.Lines[0].Words.Select(w => MapWord(w, crop, Math.Cos(angle), Math.Sin(angle), border))
            .Where(w => w.width > 0).ToArray();
        if (words.Length == 0) return 2;
        double left = words.Min(w => w.x), right = words.Max(w => w.x+w.width);
        var top = Math.Max((int)crop.Y, (int)Math.Floor(words.Min(w => w.y)));
        var bottom = Math.Min((int)(crop.Y+crop.Height), (int)Math.Ceiling(words.Max(w => w.y+w.height)));
        int height = bottom-top;
        if (height < 5 || crop.Height > 2.5*height) return 0;
        bool HasGlyph(int start, int end)
        {
            if (end-start < height*.45) return false;
            int occupied = 0;
            for (int x = start; x < end; x++)
            {
                int dark = 0;
                for (int y = top; y < bottom; y++)
                    if (raster.Pixels[y*raster.Width+x] < 155) dark++;
                if (dark >= Math.Max(2,height/10)) occupied++;
                if (occupied >= height*.32) return true;
            }
            return false;
        }
        return (HasGlyph((int)crop.X, (int)Math.Floor(left)-1) ? 1 : 0)
            + (HasGlyph((int)Math.Ceiling(right)+1, (int)(crop.X+crop.Width)) ? 1 : 0);
    }

    private static SoftwareBitmap CropBitmap(GrayPage page, BitmapBounds crop, int border, CancellationToken ct)
    {
        int width = checked((int)crop.Width), height = checked((int)crop.Height);
        // Tight single-line selections need whitespace for Windows line detection. A synthetic
        // border supplies it without including a single pixel from an adjacent line of print.
        int stride = width + 2 * border;
        int rows = height + 2 * border;
        var selected = new byte[checked(stride * rows)];
        Array.Fill(selected, (byte)255);
        for (int row = 0; row < height; row++)
        {
            ct.ThrowIfCancellationRequested();
            int start = ((int)crop.Y + row) * page.Width + (int)crop.X;
            System.Buffer.BlockCopy(page.Pixels, start, selected, (row + border) * stride + border, width);
        }
        return SoftwareBitmap.CreateCopyFromBuffer(selected.AsBuffer(), BitmapPixelFormat.Gray8, stride, rows);
    }

    private static SoftwareBitmap SmoothGray(SoftwareBitmap bitmap, CancellationToken ct)
    {
        using var gray = SoftwareBitmap.Convert(bitmap, BitmapPixelFormat.Gray8);
        int width = gray.PixelWidth, height = gray.PixelHeight;
        var source = new byte[checked(width * height)];
        gray.CopyToBuffer(source.AsBuffer());
        var pixels = (byte[])source.Clone();
        for (int y = 1; y < height - 1; y++)
        {
            ct.ThrowIfCancellationRequested();
            for (int x = 1; x < width - 1; x++)
            {
                int i = y * width + x;
                int corners = source[i-width-1] + source[i-width+1] + source[i+width-1] + source[i+width+1];
                int edges = source[i-width] + source[i+width] + source[i-1] + source[i+1];
                pixels[i] = (byte)((corners + 2 * edges + 4 * source[i]) / 16);
            }
        }
        return SoftwareBitmap.CreateCopyFromBuffer(pixels.AsBuffer(), BitmapPixelFormat.Gray8, width, height);
    }

    private static (Language? Primary, Language? Fallback) SelectLanguages(string language)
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

    private sealed record Word(string text, double x, double y, double width, double height,
        [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
        string? joinBefore = null);

    private static Word MapWord(OcrWord word, BitmapBounds crop, double cos, double sin, int border)
    {
        // Windows reports deskewed rectangles. Rotate about the crop centre to restore
        // their original image positions before adding the crop's offset on the page.
        Rect box = word.BoundingRect;
        var cx = crop.Width / 2d;
        var cy = crop.Height / 2d;
        var dx = box.X + box.Width / 2 - border - cx;
        var dy = box.Y + box.Height / 2 - border - cy;
        var x = cx + dx * cos - dy * sin;
        var y = cy + dx * sin + dy * cos;
        if (x < 0 || x >= crop.Width || y < 0 || y >= crop.Height)
            return new Word(word.Text, 0, 0, 0, 0);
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
            using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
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
