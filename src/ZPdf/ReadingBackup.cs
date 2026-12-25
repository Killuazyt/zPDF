using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace ZPdf;

// .zpdfbackup is a versioned ZIP of reading data, never a profile directory.
// Read every entry and validate its digest before offering to restore anything.
// Archive names and book paths are never used as filesystem destinations.
internal sealed class ReadingBackup(ReadingLibrary library, OcrService ocr)
{
    private const int Version = 1;
    private const int MaxPages = 8192;
    private const int MaxManifest = 24 * 1024 * 1024;
    private const int MaxTotal = 160 * 1024 * 1024;
    internal static readonly JsonSerializerOptions StrictJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        AllowDuplicateProperties = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true,
        MaxDepth = 24
    };
    private sealed record PageInfo(string Key, int Page, string Sha256);
    private sealed record Manifest(int Version, DateTimeOffset Created, ReadingLibrary.ShelfItem[] Shelf,
        PageInfo[] Pages, JsonElement Reader);
    internal sealed record Preview(DateTimeOffset Created, ReadingLibrary.ShelfItem[] Shelf,
        OcrService.BackupPage[] Pages, JsonElement Reader);
    internal sealed record Counts(int Books, int Pages);

    internal static bool IsDigest(string? value) => value is { Length: 64 } &&
        value.All(c => char.IsAsciiHexDigit(c) && !char.IsAsciiLetterLower(c));

    private static void Validate(Manifest data)
    {
        if (data.Version != Version) throw new InvalidDataException("无法读取此版本的备份，请更新 zPDF 后重试。");
        var books = new HashSet<string>();
        if (data.Shelf is not { Length: <= 50000 } || data.Shelf.Any(b =>
                b is null || !IsDigest(b.Id) || !books.Add(b.Id) || b.Title is not { Length: > 0 and <= 512 } ||
                b.Position is not { Length: <= 512 } || b.Format is not ("pdf" or "epub" or "txt" or "mobi" or "azw3")))
            throw new InvalidDataException("备份中的书架记录无效。");
        var pages = new HashSet<(string, int)>();
        if (data.Pages is not { Length: <= MaxPages } || data.Pages.Any(p => p is null || !IsDigest(p.Key) ||
                !IsDigest(p.Sha256) || p.Page < 1 || !pages.Add((p.Key, p.Page))))
            throw new InvalidDataException("备份中的 OCR 页清单无效。");
        string[] fields = ["annotations", "positions", "threads", "turns"];
        if (data.Reader.ValueKind != JsonValueKind.Object || data.Reader.EnumerateObject().Count() != fields.Length ||
            fields.Any(name => !data.Reader.TryGetProperty(name, out var rows) || rows.ValueKind != JsonValueKind.Array))
            throw new InvalidDataException("备份中的阅读记录无效。");
    }

    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

    internal Counts Save(string destination, JsonElement reader, CancellationToken ct)
    {
        var temp = Path.Combine(Path.GetDirectoryName(destination)!, $".zpdf-{Guid.NewGuid():N}.tmp");
        var shelf = library.Snapshot();
        var pages = new List<PageInfo>();
        try
        {
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var archive = new ZipArchive(output, ZipArchiveMode.Create))
            {
                int remaining = MaxTotal;
                void Write(string name, byte[] data)
                {
                    if ((remaining -= data.Length) < 0) throw new InvalidDataException("备份内容超过 160 MiB。");
                    using var entry = archive.CreateEntry(name, CompressionLevel.Fastest).Open();
                    entry.Write(data);
                }
                foreach (var page in ocr.SnapshotPages())
                {
                    ct.ThrowIfCancellationRequested();
                    if (pages.Count >= MaxPages) throw new InvalidDataException("纠错页数超过备份上限。");
                    Write($"ocr/{pages.Count}.json", page.Data);
                    pages.Add(new(page.Key, page.Page, Hash(page.Data)));
                }
                var data = new Manifest(Version, DateTimeOffset.UtcNow, shelf, pages.ToArray(), reader);
                Validate(data);
                var manifest = JsonSerializer.SerializeToUtf8Bytes(data, StrictJson);
                if (manifest.Length > MaxManifest) throw new InvalidDataException("阅读记录超过 24 MiB，请尝试不包含问答历史。");
                Write("manifest.json", manifest);
                Write("manifest.sha256", SHA256.HashData(manifest));
            }
            ct.ThrowIfCancellationRequested();
            File.Move(temp, destination, true);
            return new(shelf.Length, pages.Count);
        }
        finally { File.Delete(temp); }
    }

    internal static Preview Read(string path, CancellationToken ct)
    {
        var invalid = new InvalidDataException("备份不完整或已损坏，未导入任何记录。");
        using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (input.Length > MaxTotal + 4 * 1024 * 1024) throw new InvalidDataException("备份文件过大。");
        using var archive = new ZipArchive(input, ZipArchiveMode.Read);
        if (archive.Entries.Count is < 2 or > MaxPages + 2) throw invalid;
        int remaining = MaxTotal;
        byte[] ReadEntry(string name, int limit)
        {
            var entry = archive.GetEntry(name) ?? throw invalid;
            if (entry.Length <= 0 || entry.Length > limit || entry.Length > remaining) throw invalid;
            remaining -= (int)entry.Length;
            using var stream = entry.Open();
            var data = new byte[entry.Length];
            stream.ReadExactly(data);
            if (stream.ReadByte() != -1) throw invalid;
            return data;
        }
        var bytes = ReadEntry("manifest.json", MaxManifest);
        if (!SHA256.HashData(bytes).SequenceEqual(ReadEntry("manifest.sha256", 32))) throw invalid;
        var data = JsonSerializer.Deserialize<Manifest>(bytes, StrictJson) ?? throw invalid;
        Validate(data);
        if (archive.Entries.Count != data.Pages.Length + 2) throw invalid;
        var pages = new OcrService.BackupPage[data.Pages.Length];
        for (int i = 0; i < pages.Length; i++)
        {
            ct.ThrowIfCancellationRequested();
            var info = data.Pages[i];
            var page = ReadEntry($"ocr/{i}.json", OcrService.MaxPageBytes);
            if (Hash(page) != info.Sha256) throw invalid;
            pages[i] = OcrService.ValidatePage(info.Key, info.Page, page);
        }
        return new(data.Created, data.Shelf, pages, data.Reader);
    }

    internal Counts Restore(Preview preview, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var books = library.RestoreMissing(preview.Shelf);
        var pages = preview.Pages.Count(page => ocr.RestoreMissingPage(page, ct));
        return new(books, pages);
    }
}
