using System.Globalization;
using System.Text;
using System.Text.Json;
using ZPdf;

BackupChecks.Run();

// Some Windows Server CI images do not provide the English OCR capability.
// Local checks remain strict and a present but failing engine always fails CI.
if (args.Contains("--allow-missing-language") &&
    !Windows.Media.Ocr.OcrEngine.AvailableRecognizerLanguages.Any(language =>
        language.LanguageTag.StartsWith("en", StringComparison.OrdinalIgnoreCase)))
{
    Console.WriteLine("::warning::Windows English OCR language missing. Skipped live OCR checks.");
    return;
}
// Requires the Windows English OCR language. Generate the four orientations locally.
var folder = Directory.CreateTempSubdirectory("zpdf-ocr-check-");
try
{
    var pdf = Path.Combine(folder.FullName, "three-lines.pdf");
    File.WriteAllBytes(pdf, MakeThreeLinePdf());
    var service = new OcrService(Path.Combine(folder.FullName, "cache"));
    var region = new OcrRegion(.10, .42, .8, .10);
    const string fingerprint = "three-lines";
    for (int page = 1; page <= 4; page++)
    {
        var whole = (JsonElement)await service.RecognizeAsync(pdf, fingerprint, page, "en", null, default);
        var wholeText = string.Join(" ", Words(whole).Select(Text));
        if (!new[] { "ALPHA", "BANANA", "OMEGA" }.All(s => wholeText.Contains(s, StringComparison.OrdinalIgnoreCase)))
            throw new Exception($"Whole page {page} missed a line.");

        var cropped = (JsonElement)await service.RecognizeAsync(pdf, fingerprint, page, "en", region, default);
        var words = Words(cropped).ToArray();
        var selected = string.Join(" ", words.Select(Text));
        if (!string.Equals(selected, "MIDDLE BANANA", StringComparison.OrdinalIgnoreCase))
            throw new Exception($"Region on rotation {(page - 1) * 90} read '{selected}'.");
        foreach (var word in words)
        {
            double cx = (word.GetProperty("x").GetDouble() + word.GetProperty("width").GetDouble() / 2) /
                cropped.GetProperty("width").GetDouble();
            double cy = (word.GetProperty("y").GetDouble() + word.GetProperty("height").GetDouble() / 2) /
                cropped.GetProperty("height").GetDouble();
            if (cx < region.X || cy < region.Y || cx > region.X + region.Width || cy > region.Y + region.Height)
                throw new Exception("Selected word mapped outside of the visual region.");
        }
        if ((await service.CachedAsync(pdf, fingerprint, page, "en", default))?.GetRawText() != whole.GetRawText())
            throw new Exception("Region replaced full-page cache.");
    }
    if (!service.CachedPages(pdf, fingerprint, "en").SequenceEqual(new[] { 1, 2, 3, 4 }))
        throw new Exception("Cache enumeration missed a page.");
    Console.WriteLine("Middle line only at 0/90/180/270 degrees after full-page caching; coordinates and cached pages verified.");

    var cache = Path.Combine(folder.FullName, "cold");
    var editor = new OcrService(cache);
    var middle = await editor.RecognizeAsync(pdf, fingerprint, 1, "en", region, default);
    await editor.RecognizeAsync(pdf, fingerprint, 1, "en", region, default);
    if (editor.RegionRasterLoads != 1) throw new Exception("Repeated frame re-rendered the PDF page.");
    if (editor.CachedPages(pdf, fingerprint, "en").Length != 0) throw new Exception("Framing primed full-page OCR.");
    var line = Bounds(middle, Words(middle));
    var corrected = await editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(line,"MIDDLE PAPAYA")], 0, default);
    Expect(corrected, "TOP ALPHA MIDDLE PAPAYA BOTTOM OMEGA");
    var savedMiddle = await editor.RecognizeAsync(pdf, fingerprint, 1, "en", region, default);
    Expect(savedMiddle, "MIDDLE PAPAYA");
    var savedBox = Bounds(savedMiddle, Words(savedMiddle));
    if (Math.Abs(savedBox.X - line.X) + Math.Abs(savedBox.Y - line.Y)
        + Math.Abs(savedBox.Width - line.Width) + Math.Abs(savedBox.Height - line.Height) > .00001)
        throw new Exception("Line geometry changed.");
    var reread = await editor.RecognizeAsync(pdf, fingerprint, 1, "en", region, default, force:true);
    Expect(reread, "MIDDLE BANANA");
    // Insert an unmistakable machine-cache marker outside the edited area. A
    // forced page pass must remove it and still reapply the human correction.
    var machineFile = Directory.GetFiles(Path.Combine(cache, "v2"), "1-*.json", SearchOption.AllDirectories).Single();
    var machineText = File.ReadAllText(machineFile);
    File.WriteAllText(machineFile, machineText.Replace("ALPHA", "STALE", StringComparison.Ordinal));
    Expect(await editor.RecognizeAsync(pdf, fingerprint, 1, "en", null, default),
        "TOP STALE MIDDLE PAPAYA BOTTOM OMEGA");
    Expect(await editor.RecognizeAsync(pdf, fingerprint, 1, "en", null, default, force:true),
        "TOP ALPHA MIDDLE PAPAYA BOTTOM OMEGA");

    var reopened = new OcrService(cache);
    var fallback = await reopened.CachedAsync(pdf, fingerprint, 1, "uninstalled", default);
    Expect(fallback!.Value, "TOP ALPHA MIDDLE PAPAYA BOTTOM OMEGA");
    if (!reopened.CorrectedPages(fingerprint).SequenceEqual(new[]{1}) ||
        !reopened.CachedPages(pdf, fingerprint, "uninstalled").SequenceEqual(new[]{1}) ||
        reopened.CorrectedPages("other book").Length != 0)
        throw new Exception("Corrections must follow the fingerprint, independent of the language pack.");
    var top = Bounds(corrected, Words(corrected).Take(2));
    var bottom = Bounds(corrected, Words(corrected).TakeLast(2));
    await Task.WhenAll(editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(top,"TOP APPLE")], 1, default),
        reopened.CorrectAsync(pdf, fingerprint, 1, "en", [new(bottom,"BOTTOM PEACH")], 1, default));
    Expect((await editor.CachedAsync(pdf, fingerprint, 1, "en", default))!.Value, "TOP APPLE MIDDLE PAPAYA BOTTOM PEACH");
    await editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(top,"TOP APPLE")], 1, default); // retry
    try
    {
        await editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(top,"stale")], 1, default);
        throw new Exception("Stale concurrent edit should have failed.");
    }
    catch (InvalidOperationException ex) when (ex.Message.Contains("其他窗口")) { }
    var removed = await editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(bottom,"")], 3, default);
    Expect(removed, "TOP APPLE MIDDLE PAPAYA");
    var firstRow = removed.GetProperty("lines")[0].GetProperty("words");
    var one = Bounds(removed, [firstRow[0]]);
    var two = Bounds(removed, [firstRow[1]]);
    foreach (var fraction in new[] { .40, .65 })
    {
        var cut = one with { X = one.X + one.Width*fraction, Width = one.Width*(1-fraction) };
        try
        {
            await editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(cut,"fragment")], 4, default);
            throw new Exception("Partial crop should not discard or duplicate the rest of a word.");
        }
        catch (InvalidOperationException ex) when (ex.Message.Contains("完整的词")) { }
    }
    var space = new OcrRegion(one.X + one.Width, one.Y, two.X - (one.X + one.Width), one.Height);
    var inserted = await editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(space, "AND")], 4, default);
    Expect(inserted, "TOP AND APPLE MIDDLE PAPAYA");
    if (inserted.GetProperty("lines")[0].GetProperty("words").GetArrayLength() != 3)
        throw new Exception("Missed word was not inserted between its neighbors.");
    var slightDrift = one with { X = one.X + one.Width*.04, Width = one.Width*.96 };
    var tolerant = await editor.CorrectAsync(pdf, fingerprint, 1, "en", [new(slightDrift,"FIRST")], 5, default);
    Expect(tolerant, "FIRST AND APPLE MIDDLE PAPAYA");
    var backupFile = Path.Combine(folder.FullName, "real.zpdfbackup");
    var shelf = new ReadingLibrary(Path.Combine(folder.FullName, "shelf.json"));
    var emptyReader = JsonDocument.Parse("""{"positions":[],"annotations":[],"threads":[],"turns":[]}""");
    new ReadingBackup(shelf, editor).Save(backupFile, emptyReader.RootElement, default);
    var migrated = new OcrService(Path.Combine(folder.FullName, "migrated"));
    new ReadingBackup(shelf, migrated).Restore(ReadingBackup.Read(backupFile, default), default);
    Expect((await migrated.CachedAsync(pdf, fingerprint, 1, "uninstalled", default))!.Value, "FIRST AND APPLE MIDDLE PAPAYA");
    Console.WriteLine("Cold save/search, stable boxes, genuine re-recognition, restart, absent language, concurrent edits, deletion and reusable region raster passed.");
}
finally { folder.Delete(recursive: true); }

static IEnumerable<JsonElement> Words(JsonElement output) => output.GetProperty("lines").EnumerateArray()
    .SelectMany(line => line.GetProperty("words").EnumerateArray());
static string Text(JsonElement word) => word.GetProperty("text").GetString()!;

static void Expect(JsonElement page, string expected)
{
    var actual = string.Join(" ", Words(page).Select(Text));
    if (actual != expected) throw new Exception($"Expected '{expected}', obtained '{actual}'.");
}

static OcrRegion Bounds(JsonElement page, IEnumerable<JsonElement> selection)
{
    var words = selection.ToArray();
    var width = page.GetProperty("width").GetDouble();
    var height = page.GetProperty("height").GetDouble();
    double left = words.Min(w => w.GetProperty("x").GetDouble());
    double top = words.Min(w => w.GetProperty("y").GetDouble());
    double right = words.Max(w => w.GetProperty("x").GetDouble() + w.GetProperty("width").GetDouble());
    double bottom = words.Max(w => w.GetProperty("y").GetDouble() + w.GetProperty("height").GetDouble());
    return new(left/width, top/height, (right-left)/width, (bottom-top)/height);
}

static byte[] MakeThreeLinePdf()
{
    var objects = new List<string> {
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 4 /Kids [4 0 R 6 0 R 8 0 R 10 0 R] >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    };
    string[] matrices = ["1 0 0 1 0 0", "0 1 -1 0 400 0", "-1 0 0 -1 400 400", "0 -1 1 0 0 400"];
    foreach (var (matrix, i) in matrices.Select((m, i) => (m, i)))
    {
        objects.Add($"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Rotate {90*i} " +
            $"/Resources << /Font << /F1 3 0 R >> >> /Contents {5+2*i} 0 R >>");
        var content = $"q {matrix} cm BT /F1 20 Tf 70 300 Td (TOP ALPHA) Tj 0 -100 Td (MIDDLE BANANA) Tj " +
            "0 -100 Td (BOTTOM OMEGA) Tj ET Q\n";
        objects.Add($"<< /Length {content.Length} >>\nstream\n{content}endstream");
    }
    var pdf = new StringBuilder("%PDF-1.4\n");
    var offsets = new List<int>();
    for (int i = 0; i < objects.Count; i++)
    {
        offsets.Add(pdf.Length);
        pdf.Append($"{i+1} 0 obj\n{objects[i]}\nendobj\n");
    }
    int xref = pdf.Length;
    pdf.Append($"xref\n0 {objects.Count+1}\n0000000000 65535 f \n");
    foreach (var offset in offsets) pdf.Append(offset.ToString("D10", CultureInfo.InvariantCulture) + " 00000 n \n");
    pdf.Append($"trailer\n<< /Root 1 0 R /Size {objects.Count+1} >>\nstartxref\n{xref}\n%%EOF\n");
    return Encoding.ASCII.GetBytes(pdf.ToString());
}
