using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ZPdf;

internal sealed class ReadingLibrary
{
    internal sealed record Book(string Id, string Path, string Title, string Format, string Position, DateTimeOffset LastOpened);
    // Only portable labels and content identity travel between machines.
    internal sealed record ShelfItem(string Id, string Title, string Format, string Position, DateTimeOffset LastOpened);
    private sealed record State(List<Book> Recent, HashSet<string> TranslationEnabled);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly string file;
    private readonly string mutexName;
    internal const int MaxCoverBytes = 150 * 1024;

    public ReadingLibrary() : this(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "zPDF", "library.json")) { }

    internal ReadingLibrary(string file)
    {
        this.file = Path.GetFullPath(file);
        // File associations can start multiple application processes with the same library.
        mutexName = "zPDF-library-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(this.file.ToUpperInvariant())));
    }

    private T Access<T>(Func<State, T> action, bool write = false)
    {
        using var mutex = new Mutex(false, mutexName);
        try
        {
            if (!mutex.WaitOne(TimeSpan.FromSeconds(3))) throw new IOException("近期阅读正在保存，请重试。");
        }
        catch (AbandonedMutexException) { /* We own the lock. Atomic replacement keeps the previous file usable. */ }
        try
        {
            State state = new([], []);
            if (File.Exists(file))
            {
                state = JsonSerializer.Deserialize<State>(File.ReadAllBytes(file), Json)
                    ?? throw new IOException("近期阅读记录无效。");
                if (state.Recent is null || state.TranslationEnabled is null) throw new IOException("近期阅读记录无效。");
            }
            var result = action(state);
            if (write)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(file)!);
                var temporary = file + ".tmp";
                File.WriteAllBytes(temporary, JsonSerializer.SerializeToUtf8Bytes(state, Json));
                File.Move(temporary, file, true);
            }
            return result;
        }
        finally { mutex.ReleaseMutex(); }
    }

    public IReadOnlyList<Book> Recent() => Access(state => state.Recent);
    internal ShelfItem[] Snapshot() => Access(state => state.Recent.Select(book =>
        new ShelfItem(book.Id, book.Title, book.Format, book.Position, book.LastOpened)).ToArray());

    internal int RestoreMissing(IReadOnlyList<ShelfItem> books) => Access(state =>
    {
        var existing = state.Recent.Select(book => book.Id).ToHashSet();
        var count = 0;
        foreach (var book in books)
        {
            if (!existing.Add(book.Id)) continue;
            // Empty paths use the normal relocation flow and require the original SHA-256.
            state.Recent.Add(new Book(book.Id, "", book.Title, book.Format, book.Position, book.LastOpened));
            count++;
        }
        return count;
    }, true);

    internal sealed record MatchResult(int Selected, int Matched, int Unreadable);

    internal async Task<MatchResult> LocateAsync(string[] files, CancellationToken ct)
    {
        // Hash only explicitly selected files. The shelf lock must not be held
        // while reading large books or waiting for a removable drive.
        var wanted = Recent().Where(book => !File.Exists(book.Path)).ToDictionary(book => book.Id);
        var matches = new Dictionary<string,string>();
        int unreadable = 0;
        foreach (var path in files)
        {
            ct.ThrowIfCancellationRequested();
            if (matches.Count == wanted.Count) break;
            var format = Path.GetExtension(path).TrimStart('.').ToLowerInvariant();
            if (format is not ("pdf" or "epub" or "mobi" or "azw3" or "txt")) continue;
            try
            {
                using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536,
                    FileOptions.Asynchronous | FileOptions.SequentialScan);
                var id = Convert.ToHexString(await SHA256.HashDataAsync(stream, ct).ConfigureAwait(false));
                if (wanted.TryGetValue(id, out var book) && format == book.Format) matches.TryAdd(id, path);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { unreadable++; }
        }
        ct.ThrowIfCancellationRequested();
        if (matches.Count == 0) return new(files.Length, 0, unreadable);
        return Access(state =>
        {
            ct.ThrowIfCancellationRequested();
            int matched = 0;
            for (int i = 0; i < state.Recent.Count; i++)
            {
                var current = state.Recent[i];
                if (!matches.TryGetValue(current.Id, out var path) || current != wanted[current.Id]) continue;
                state.Recent[i] = current with { Path = path };
                matched++;
            }
            return new MatchResult(files.Length, matched, unreadable);
        }, true);
    }
    public Book Find(string id) => Access(state => state.Recent.Find(entry => entry.Id == id))
        ?? throw new IOException("这条近期阅读记录已移除。");
    public bool IsTranslationEnabled(string id) => Access(state => state.TranslationEnabled.Contains(id));

    public void SetTranslation(string id, bool enabled) => Access(state =>
        enabled ? state.TranslationEnabled.Add(id) : state.TranslationEnabled.Remove(id), true);

    public void Opened(string id, string path, string title, string format, string? position) => Access(state =>
    {
        var previous = state.Recent.Find(entry => entry.Id == id);
        // A reused filename can point at a new edition. Keep both identities available for relocation.
        state.Recent.RemoveAll(entry => entry.Id == id);
        var book = new Book(id, path, title, format, position ?? previous?.Position ?? "", DateTimeOffset.UtcNow);
        state.Recent.Insert(0, book);
        return book;
    }, true);

    public void SetPosition(string id, string position) => Access(state =>
    {
        var index = state.Recent.FindIndex(entry => entry.Id == id);
        if (index >= 0) state.Recent[index] = state.Recent[index] with { Position = position };
        return index;
    }, true);

    private string? CoverPath(string id) => id.Length == 64 && id.All(char.IsAsciiHexDigit)
        ? Path.Combine(Path.GetDirectoryName(file)!, "covers", id.ToUpperInvariant() + ".jpg") : null;

    public bool HasCover(string id) => File.Exists(CoverPath(id));

    public void SaveCover(string id, byte[] jpeg) => Access(state =>
    {
        var path = CoverPath(id) ?? throw new IOException("封面记录无效。");
        if (jpeg.Length is < 4 or > MaxCoverBytes || jpeg[0] != 0xff || jpeg[1] != 0xd8 ||
            jpeg[^2] != 0xff || jpeg[^1] != 0xd9) throw new IOException("请选择有效的 JPEG 缩略图。");
        if (!state.Recent.Any(book => book.Id == id) || File.Exists(path)) return false;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path + ".tmp", jpeg);
        File.Move(path + ".tmp", path, true);
        return true;
    });

    public byte[]? ReadCover(string id) => Access(state =>
    {
        if (!state.Recent.Any(book => book.Id == id) || CoverPath(id) is not { } path) return null;
        var info = new FileInfo(path);
        return info.Exists && info.Length is > 0 and <= MaxCoverBytes ? File.ReadAllBytes(path) : null;
    });

    private void DeleteCover(string id)
    {
        if (CoverPath(id) is { } path && File.Exists(path)) File.Delete(path);
    }

    public void Remove(string id) => Access(state =>
    {
        var count = state.Recent.RemoveAll(entry => entry.Id == id);
        if (count > 0) DeleteCover(id);
        return count;
    }, true);

    public void Clear() => Access(state =>
    {
        foreach (var entry in state.Recent) DeleteCover(entry.Id);
        return state.Recent.RemoveAll(_ => true);
    }, true);
}
