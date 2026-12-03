using System.Globalization;
using System.Text;
using System.Text.Json;
using ZPdf;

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
}
finally { folder.Delete(recursive: true); }

static IEnumerable<JsonElement> Words(JsonElement output) => output.GetProperty("lines").EnumerateArray()
    .SelectMany(line => line.GetProperty("words").EnumerateArray());
static string Text(JsonElement word) => word.GetProperty("text").GetString()!;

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
