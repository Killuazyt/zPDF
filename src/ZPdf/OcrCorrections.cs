using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ZPdf;

public sealed record OcrEdit(OcrRegion Region, string Text);

public sealed partial class OcrService
{
    // Coordinates in the corrections file are fractions of the upright page.
    // Keep a complete machine result so that edited pages remain usable offline,
    // even if the OCR language pack or the disposable OCR cache is removed.
    private sealed record CorrectionPage(int Revision, JsonElement Base, List<Correction> Edits);
    private sealed record Correction(int Revision, OcrRegion Region, string Text, List<Word> Words);
    private sealed record Line(List<Word> Words);
    private sealed record PageWords(double Width, double Height, List<Line> Lines);

    private string CorrectionsFolder(string fingerprint) => Path.Combine(correctionRoot,
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(fingerprint))));

    private string CorrectionsFile(string fingerprint, int page) => Path.Combine(CorrectionsFolder(fingerprint), page + ".json");

    public int[] CorrectedPages(string fingerprint)
    {
        var folder = CorrectionsFolder(fingerprint);
        if (!Directory.Exists(folder)) return [];
        return Directory.EnumerateFiles(folder, "*.json").Select(Path.GetFileNameWithoutExtension)
            .Select(name => int.TryParse(name, out int page) ? page : 0).Where(page => page > 0).Order().ToArray();
    }

    private CorrectionPage? ReadCorrections(string fingerprint, int page)
    {
        try
        {
            using var file = new FileStream(CorrectionsFile(fingerprint, page), FileMode.Open, FileAccess.Read,
                FileShare.Read | FileShare.Delete);
            return JsonSerializer.Deserialize<CorrectionPage>(file, Json) ?? throw new InvalidDataException("本页纠错文件为空。");
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    public async Task<JsonElement> CorrectAsync(string path, string fingerprint, int page, string language,
        IReadOnlyList<OcrEdit> edits, int expectedRevision, CancellationToken ct)
    {
        if (page < 1 || expectedRevision < 0 || edits.Count == 0) throw new ArgumentException("缺少要保存的 OCR 行。");
        foreach (var edit in edits)
        {
            if (edit?.Region is not { } r || !double.IsFinite(r.X + r.Y + r.Width + r.Height)
                || r.X < 0 || r.Y < 0 || r.Width <= 0 || r.Height <= 0 || r.X + r.Width > 1.000001 || r.Y + r.Height > 1.000001
                || edit.Text is null || edit.Text.Contains('\n') || edit.Text.Contains('\r'))
                throw new ArgumentException("每条纠错应对应书页内的一行文字。");
        }
        var (primary, fallback) = SelectLanguages(language);
        var raw = await RawCacheAsync(path, fingerprint, page, primary, fallback, ct)
            ?? ReadCorrections(fingerprint, page)?.Base
            ?? await RecognizeRawAsync(path, fingerprint, page, language, null, ct);
        return await Task.Run(() => SaveCorrections(fingerprint, page, edits, expectedRevision, raw, ct), ct);
    }

    private JsonElement SaveCorrections(string fingerprint, int page, IReadOnlyList<OcrEdit> edits, int expectedRevision,
        JsonElement raw, CancellationToken ct)
    {
        var path = CorrectionsFile(fingerprint, page);
        return WithPageLock(path, ct, () =>
        {
            var saved = ReadCorrections(fingerprint, page);
            return SaveEdits(path, saved, edits, expectedRevision, raw, ct);
        });
    }

    private static T WithPageLock<T>(string path, CancellationToken ct, Func<T> action)
    {
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(path.ToUpperInvariant())));
        using var mutex = new Mutex(false, @"Local\zPDF.OCR." + key);
        try { while (!mutex.WaitOne(100)) ct.ThrowIfCancellationRequested(); }
        catch (AbandonedMutexException) { /* An interrupted writer still leaves the last atomic snapshot. */ }
        try
        {
            ct.ThrowIfCancellationRequested();
            return action();
        }
        finally { mutex.ReleaseMutex(); }
    }

    private static JsonElement SaveEdits(string path, CorrectionPage? saved, IReadOnlyList<OcrEdit> edits,
        int expectedRevision, JsonElement raw, CancellationToken ct)
    {
        var revision = saved?.Revision ?? 0;
        var records = saved?.Edits.ToList() ?? [];
        foreach (var edit in edits)
        {
            var newest = records.LastOrDefault(c => Overlaps(c.Region, edit.Region));
            if (newest?.Region == edit.Region && newest.Text == edit.Text) continue;
            if (records.Any(c => c.Revision > expectedRevision && c.Revision <= revision && Overlaps(c.Region, edit.Region)))
                throw new InvalidOperationException("此行已在其他窗口修改。请重开纠错并核对最新文字。");
            var current = ApplyCorrections(raw, new CorrectionPage(revision, raw, records), null).Deserialize<PageWords>(Json)!;
            if (CutsThroughWord(edit.Region, current))
                throw new InvalidOperationException("选区截断了本页文字层中的一个词，请框住完整的词或整行再保存。");
            var replacements = ReplacementWords(edit, current);
            records.RemoveAll(c => c.Region == edit.Region);
            records.Add(new Correction(revision+1, edit.Region, edit.Text, replacements));
        }
        if (!records.Any(c => c.Revision > revision)) return ApplyCorrections(raw, saved, null);
        var next = new CorrectionPage(revision+1, raw, records);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(output, next, Json);
                output.Flush(true);
            }
            ct.ThrowIfCancellationRequested();
            File.Move(temp, path, true);
        }
        finally { File.Delete(temp); }
        return ApplyCorrections(raw, next, null);
    }

    // Ignore tiny intersections between ascenders and descenders on adjacent lines.
    private static bool Overlaps(OcrRegion a, OcrRegion b)
    {
        double vertical = Math.Min(a.Y+a.Height,b.Y+b.Height)-Math.Max(a.Y,b.Y);
        return vertical > Math.Min(a.Height,b.Height)*.4 && a.X < b.X+b.Width && b.X < a.X+a.Width;
    }

    private static bool ContainsCenter(OcrRegion region, Word word, double width, double height)
    {
        var x = (word.x + word.width/2)/width;
        var y = (word.y + word.height/2)/height;
        return x >= region.X && x <= region.X+region.Width && y >= region.Y && y <= region.Y+region.Height;
    }

    private static bool CutsThroughWord(OcrRegion region, PageWords page)
    {
        // Region OCR can split a word that the page pass kept together. There
        // is no trustworthy character-to-pixel mapping inside that machine
        // token. Reject a substantial cut rather than delete or duplicate its
        // unreviewed prefix/suffix. Allow normal crop vs. page bounding-box jitter.
        var left = region.X * page.Width;
        var right = (region.X + region.Width) * page.Width;
        var top = region.Y * page.Height;
        var bottom = (region.Y + region.Height) * page.Height;
        foreach (var line in page.Lines)
        foreach (var w in line.Words)
        {
            double overlapY = Math.Min(w.y + w.height, bottom) - Math.Max(w.y, top);
            if (overlapY < .55 * Math.Min(w.height, bottom - top)) continue;
            double overlap = Math.Min(w.x + w.width, right) - Math.Max(w.x, left);
            double tolerance = Math.Max(2, .20 * w.height);
            if (overlap <= Math.Min(tolerance, .25 * (right - left))) continue;
            if (w.width - overlap > Math.Max(tolerance, .22 * w.width)) return true;
        }
        return false;
    }

    private static List<Word> ReplacementWords(OcrEdit edit, PageWords page)
    {
        var words = page.Lines.SelectMany(line=>line.Words).Where(w=>ContainsCenter(edit.Region,w,page.Width,page.Height)).ToList();
        var text = edit.Text.Trim();
        var tokens = Regex.Matches(text, @"[\u3400-\u9fff]|[^\s\u3400-\u9fff]+");
        var result = new List<Word>(tokens.Count);
        double left = 0, top = 0, spanWidth = 1, spanHeight = 1;
        if (words.Count > 0 && tokens.Count == words.Count)
        {
            // A tight crop and a full-page OCR pass can disagree by a few pixels.
            // Fit the raw word proportions to the exact envelope the reader edited.
            left = words.Min(w => w.x);
            top = words.Min(w => w.y);
            spanWidth = words.Max(w => w.x + w.width) - left;
            spanHeight = words.Max(w => w.y + w.height) - top;
        }
        int end = 0;
        for (int i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            string? join = i == 0 ? null : text[end..token.Index];
            var r = edit.Region;
            if (tokens.Count == words.Count)
            {
                var w = words[i];
                result.Add(new Word(token.Value, r.X + r.Width * (w.x - left) / spanWidth,
                    r.Y + r.Height * (w.y - top) / spanHeight, r.Width * w.width / spanWidth,
                    r.Height * w.height / spanHeight, join));
            }
            else
                result.Add(new Word(token.Value, r.X+r.Width*token.Index/text.Length, r.Y, r.Width*token.Length/text.Length, r.Height, join));
            end = token.Index + token.Length;
        }
        return result;
    }

    private static JsonElement ApplyCorrections(JsonElement raw, CorrectionPage? saved, OcrRegion? region, bool rawRegion = false)
    {
        if (saved is null) return raw;
        var page = raw.Deserialize<PageWords>(Json)!;
        if (!rawRegion)
        {
            foreach (var edit in saved.Edits)
            {
                if (region is not null && !Overlaps(edit.Region, region)) continue;
                // Replace in the original reading order, also when an engine has
                // split a corrected line differently. Keep words outside this span.
                Line? target = null;
                int index = 0;
                foreach (var line in page.Lines)
                {
                    int at = line.Words.FindIndex(w=>ContainsCenter(edit.Region,w,page.Width,page.Height));
                    if (at < 0) continue;
                    if (target is null) { target = line; index = at; }
                    line.Words.RemoveAll(w=>ContainsCenter(edit.Region,w,page.Width,page.Height));
                }
                var addition = edit.Words.Where(w=>region is null || ContainsCenter(region,w,1,1))
                    .Select(w=>w with { x=w.x*page.Width, y=w.y*page.Height, width=w.width*page.Width, height=w.height*page.Height }).ToList();
                if (addition.Count == 0) continue;
                if (target is null)
                {
                    var first = addition[0];
                    target = FindNeighborLine(page, first);
                    if (target is null)
                    {
                        var at = page.Lines.FindIndex(line => line.Words.Count > 0 && line.Words[0].y > first.y);
                        target = new Line([]);
                        page.Lines.Insert(at < 0 ? page.Lines.Count : at, target);
                    }
                    else
                    {
                        index = target.Words.FindIndex(w => w.x + w.width / 2 > first.x + first.width / 2);
                        if (index < 0) index = target.Words.Count;
                    }
                }
                target.Words.InsertRange(index, addition);
            }
        }
        return JsonSerializer.SerializeToElement(new { page.Width, page.Height,
            lines = page.Lines.Where(line=>line.Words.Count > 0), saved.Revision }, Json);
    }

    private static Line? FindNeighborLine(PageWords page, Word word)
    {
        // A cropped line sometimes finds a word the full-page pass omitted. Put
        // it between its neighbors rather than appending a second line of text.
        double best = double.PositiveInfinity;
        Line? nearest = null;
        foreach (var line in page.Lines)
        {
            if (line.Words.Count == 0) continue;
            var first = line.Words[0];
            var left = line.Words.Min(w => w.x);
            var right = line.Words.Max(w => w.x + w.width);
            var gap = Math.Max(0, Math.Max(left - (word.x + word.width), word.x - right));
            var dy = Math.Abs((first.y + first.height / 2) - (word.y + word.height / 2));
            if (dy > Math.Min(first.height, word.height) / 2 || gap > 2 * word.height) continue;
            if (gap + dy < best) { best = gap + dy; nearest = line; }
        }
        return nearest;
    }
}
