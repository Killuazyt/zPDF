using System.IO;
using System.Text.Json;
using Microsoft.Win32;

namespace ZPdf;

public sealed partial class ReaderWindow
{
    private const string BackupFilter = "zPDF 阅读备份 (*.zpdfbackup)|*.zpdfbackup";
    private (string Id, ReadingBackup.Preview Data)? pendingBackup;
    private bool backupBusy;

    private async Task<object?> BackupAsync(string method, JsonElement payload)
    {
        if (backupBusy) throw new InvalidOperationException("正在处理阅读备份，请稍候。");
        backupBusy = true;
        var ct = lifetime.Token;
        try
        {
            var backup = new ReadingBackup(library, ocr);
            if (method is "backup/save" or "backup/open")
            {
                pendingBackup = null;
                bool save = method == "backup/save";
                if (!save && document != null) throw new InvalidOperationException("请先回到书架再恢复数据。");
                FileDialog dialog = save
                    ? new SaveFileDialog { Title = "备份阅读数据", OverwritePrompt = true,
                        FileName = $"zPDF-阅读备份-{DateTime.Now:yyyy-MM-dd-HHmm}.zpdfbackup" }
                    : new OpenFileDialog { Title = "选择阅读备份", CheckFileExists = true };
                dialog.Filter = BackupFilter;
                dialog.DefaultExt = ".zpdfbackup";
                var path = await Dispatcher.InvokeAsync(() => chooseFiles(dialog).FirstOrDefault());
                if (path is null) return null;
                if (!Path.GetExtension(path).Equals(".zpdfbackup", StringComparison.OrdinalIgnoreCase))
                    throw new IOException("请选择扩展名为 .zpdfbackup 的文件。");
                if (save) return await Task.Run(() => backup.Save(path, payload, ct), ct);
                var data = await Task.Run(() => ReadingBackup.Read(path, ct), ct);
                if (document != null) throw new InvalidOperationException("图书已切换，请返回书架后再导入。");
                var id = Guid.NewGuid().ToString("N");
                pendingBackup = (id, data);
                return new { id, data.Created, books = data.Shelf.Length, pages = data.Pages.Length, data.Reader };
            }
            // The UI passes only a one-use id. It cannot request an arbitrary
            // path or replace the validated data between preview and import.
            if (pendingBackup is not { } preview || preview.Id != Value(payload, "id"))
                throw new InvalidOperationException("备份预览已失效，请重新选择文件。");
            pendingBackup = null;
            if (method == "backup/cancel") return null;
            if (document != null) throw new InvalidOperationException("请先回到书架再恢复数据。");
            return await Task.Run(() => backup.Restore(preview.Data, ct), ct);
        }
        catch (Exception ex) when (ex is JsonException or EndOfStreamException)
        {
            throw new InvalidDataException("阅读数据格式无效，请检查文件是否完整。", ex);
        }
        finally { backupBusy = false; }
    }
}
