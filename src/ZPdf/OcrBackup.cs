using System.IO;
using System.Text.Json;

namespace ZPdf;

public sealed partial class OcrService
{
    // Key is the existing SHA-256 folder name. This also covers corrections to
    // books already removed from Recent. No PDF or disposable OCR cache is read.
    internal sealed record BackupPage(string Key, int Page, byte[] Data);
    internal const int MaxPageBytes = 4 * 1024 * 1024;

    internal IEnumerable<BackupPage> SnapshotPages()
    {
        if (!Directory.Exists(correctionRoot)) yield break;
        foreach (var folder in Directory.EnumerateDirectories(correctionRoot))
        {
            var key = Path.GetFileName(folder);
            if (!ReadingBackup.IsDigest(key) || File.GetAttributes(folder).HasFlag(FileAttributes.ReparsePoint)) continue;
            foreach (var path in Directory.EnumerateFiles(folder, "*.json"))
            {
                if (!int.TryParse(Path.GetFileNameWithoutExtension(path), out var page) ||
                    page < 1 || File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) continue;
                using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
                if (input.Length > MaxPageBytes) throw new InvalidDataException("有一页 OCR 纠错超过 4 MiB，备份未创建。");
                var data = new byte[input.Length];
                input.ReadExactly(data);
                yield return ValidatePage(key, page, data);
            }
        }
    }

    internal static BackupPage ValidatePage(string key, int number, byte[] bytes)
    {
        static bool Inside(double x, double y, double w, double h, double width, double height) =>
            x >= 0 && y >= 0 && w > 0 && h > 0 && x+w <= width+.00001 && y+h <= height+.00001;
        static bool ValidWord(Word word, double width, double height) =>
            word?.text is { Length: > 0 and <= 65536 } && (word.joinBefore?.Length ?? 0) <= 65536 &&
            Inside(word.x, word.y, word.width, word.height, width, height);

        var invalid = new InvalidDataException("备份中的 OCR 纠错页无效。");
        if (!ReadingBackup.IsDigest(key) || number <= 0 || bytes.Length is 0 or > MaxPageBytes) throw invalid;
        var saved = JsonSerializer.Deserialize<CorrectionPage>(bytes, ReadingBackup.StrictJson);
        if (saved is not { Revision: > 0 and < int.MaxValue, Edits.Count: > 0 and <= 4096 }) throw invalid;
        var page = saved.Base.Deserialize<PageWords>(ReadingBackup.StrictJson);
        if (page is not { Width: > 0 and <= 16384, Height: > 0 and <= 16384, Lines.Count: <= 16384 }) throw invalid;
        foreach (var line in page.Lines)
            if (line?.Words is null || line.Words.Any(w => !ValidWord(w, page.Width, page.Height))) throw invalid;
        foreach (var edit in saved.Edits)
            if (edit?.Region is not { } r || !Inside(r.X, r.Y, r.Width, r.Height, 1, 1) ||
                edit.Revision < 1 || edit.Revision > saved.Revision || edit.Text is not { Length: <= 65536 } ||
                edit.Text.Contains('\n') || edit.Text.Contains('\r') || edit.Words is null ||
                edit.Words.Any(w => !ValidWord(w, 1, 1))) throw invalid;
        return new BackupPage(key, number, bytes);
    }

    internal bool RestoreMissingPage(BackupPage entry, CancellationToken ct)
    {
        if (!ReadingBackup.IsDigest(entry.Key) || entry.Page < 1) throw new InvalidDataException("纠错页编号无效。");
        var folder = Path.Combine(correctionRoot, entry.Key);
        var path = Path.Combine(folder, entry.Page + ".json");
        return WithPageLock(path, ct, () =>
        {
            if (File.Exists(path)) return false;
            Directory.CreateDirectory(folder);
            if (File.GetAttributes(folder).HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("无法将纠错写入链接目录。");
            var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllBytes(temp, entry.Data);
                ct.ThrowIfCancellationRequested();
                File.Move(temp, path, false);
                return true;
            }
            finally { File.Delete(temp); }
        });
    }
}
