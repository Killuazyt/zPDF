using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ZPdf;

internal static class BackupChecks
{
    private static void Require(bool condition, string reason)
    {
        if (!condition) throw new Exception(reason);
    }

    internal static void Run()
    {
        var temp = Directory.CreateTempSubdirectory("zpdf-backup-check-");
        try
        {
            var source = new ReadingLibrary(Path.Combine(temp.FullName, "old/library.json"));
            var cache = new OcrService(Path.Combine(temp.FullName, "old/ocr"));
            var id = new string('A', 64);
            var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)));
            var privatePath = Path.Combine(temp.FullName, "private-folder", "private-file.pdf");
            source.Opened(id, privatePath, "Test", "pdf", "Page 7");
            source.SetTranslation(id, true);
            File.WriteAllText(Path.Combine(temp.FullName, "old/translation.json"), "sentinel-outside-backup");
            var page = Encoding.UTF8.GetBytes("""
                {"revision":1,"base":{"width":10,"height":10,"lines":[{"words":[{"text":"test","x":1,"y":2,"width":3,"height":1}]}]},
                 "edits":[{"revision":1,"region":{"x":0.1,"y":0.2,"width":0.3,"height":0.1},"text":"改",
                           "words":[{"text":"改","x":0.1,"y":0.2,"width":0.3,"height":0.1}]}]}
                """);
            cache.RestoreMissingPage(OcrService.ValidatePage(key, 7, page), default);
            var backup = new ReadingBackup(source, cache);
            var path = Path.Combine(temp.FullName, "test.zpdfbackup");
            var reader = JsonSerializer.SerializeToElement(new { annotations = new[] { new { note = "示例" } },
                positions = Array.Empty<int>(), threads = Array.Empty<int>(), turns = Array.Empty<int>() });
            Require(backup.Save(path, reader, default) == new ReadingBackup.Counts(1, 1), "Unexpected export count.");
            var original = File.ReadAllBytes(path);
            using (var archive = ZipFile.OpenRead(path))
            {
                Require(archive.Entries.Count == 3, "Unexpected archive entries.");
                foreach (var e in archive.Entries)
                {
                    using var text = new StreamReader(e.Open());
                    string content = text.ReadToEnd();
                    Require(!content.Contains("private-") && !content.Contains("translationEnabled") &&
                        !content.Contains("sentinel-outside-backup"), "Private settings or paths leaked.");
                }
            }
            var preview = ReadingBackup.Read(path, default);
            var target = new ReadingLibrary(Path.Combine(temp.FullName, "new/library.json"));
            var fresh = new OcrService(Path.Combine(temp.FullName, "new/ocr"));
            var restore = new ReadingBackup(target, fresh);
            Require(preview.Reader.GetProperty("annotations")[0].GetProperty("note").GetString() == "示例", "Unicode lost.");
            Require(target.Recent().Count == 0 && !fresh.CorrectedPages(id).Any(), "Preview changed local state.");
            Require(restore.Restore(preview, default) == new ReadingBackup.Counts(1, 1), "Failed to restore.");
            Require(target.Find(id).Path == "" && !target.IsTranslationEnabled(id), "A path or translation setting was restored.");
            Require(fresh.CorrectedPages(id).SequenceEqual([7]), "Restored OCR is not keyed by content.");
            target.Opened(id, "new-file.pdf", "New title", "pdf", "Page 12");
            var updated = new OcrService(Path.Combine(temp.FullName, "revised"));
            updated.RestoreMissingPage(OcrService.ValidatePage(key, 7, Encoding.UTF8.GetBytes(
                Encoding.UTF8.GetString(page).Replace("改", "新"))), default);
            Require(new ReadingBackup(target, updated).Restore(preview, default) == new ReadingBackup.Counts(0, 0) &&
                target.Find(id).Position == "Page 12" && Encoding.UTF8.GetString(updated.SnapshotPages().Single().Data).Contains("新"),
                "Overwrote newer reading data.");
            Require(restore.Restore(preview, default) == new ReadingBackup.Counts(0, 0), "Import is not idempotent.");

            using var cancel = new CancellationTokenSource();
            cancel.Cancel();
            try { backup.Save(path, reader, cancel.Token); throw new Exception("Ignored cancellation."); }
            catch (OperationCanceledException) { }
            Require(File.ReadAllBytes(path).SequenceEqual(original), "Failed export replaced a good backup.");

            void Reject(Action<ZipArchive> alter)
            {
                File.WriteAllBytes(path, original);
                using (var archive = ZipFile.Open(path, ZipArchiveMode.Update)) alter(archive);
                try { ReadingBackup.Read(path, default); throw new Exception("Accepted an invalid backup."); }
                catch (Exception ex) when (ex is InvalidDataException or JsonException) { }
            }
            void ChangeManifest(ZipArchive archive, Action<JsonNode> change)
            {
                var entry = archive.GetEntry("manifest.json")!;
                JsonNode doc;
                using (var stream = entry.Open()) doc = JsonNode.Parse(stream)!;
                change(doc);
                entry.Delete();
                archive.GetEntry("manifest.sha256")!.Delete();
                var bytes = JsonSerializer.SerializeToUtf8Bytes(doc);
                using (var stream = archive.CreateEntry("manifest.json").Open()) stream.Write(bytes);
                using (var stream = archive.CreateEntry("manifest.sha256").Open()) stream.Write(SHA256.HashData(bytes));
            }
            Reject(z => z.CreateEntry("../outside"));
            Reject(z => z.GetEntry("manifest.sha256")!.Delete());
            Reject(z => { using var s = z.GetEntry("ocr/0.json")!.Open(); s.WriteByte(1); });
            Reject(z => ChangeManifest(z, doc => doc["version"] = 99));
            Reject(z => ChangeManifest(z, doc => doc["pages"]![0]!["key"] = "../unexpected"));
            Reject(z => ChangeManifest(z, doc => doc["shelf"]![0]!["path"] = privatePath));
            Reject(z => ChangeManifest(z, doc => doc["reader"]!["secret"] = "unsupported field"));
            try
            {
                OcrService.ValidatePage(key, 7, Encoding.UTF8.GetBytes(Encoding.UTF8.GetString(page).Replace("0.3", "1.3")));
                throw new Exception("Accepted invalid OCR coordinates.");
            }
            catch (InvalidDataException) { }
            Console.WriteLine("Backup checks passed: clean migration, privacy, preview, conflicts, retry, cancellation and malformed archives.");
        }
        finally { temp.Delete(recursive: true); }
    }
}
