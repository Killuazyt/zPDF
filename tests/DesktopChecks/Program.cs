using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;
using ZPdf;

// Two real WebView2 environments. Only the picker answers, credentials and
// network are substituted; the production reader handles every RPC.
internal static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
        Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", null);
        Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", null);
        _ = CoreWebView2Environment.GetAvailableBrowserVersionString();
        var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        app.Startup += async (_, _) =>
        {
            var root = Directory.CreateTempSubdirectory("zpdf-desktop-");
            int code = 0;
            try { await Check(root.FullName, args.Length == 2 && args[0] == "--screenshots" ? args[1] : null); }
            catch (Exception ex) { Console.Error.WriteLine(ex); code = 1; }
            finally
            {
                foreach (Window window in app.Windows.Cast<Window>().ToList()) window.Close();
                // The WebView2 browser process releases the temporary databases asynchronously.
                await Task.Delay(650);
                for (int i=0; i<40 && Directory.Exists(root.FullName); i++)
                {
                    try { root.Delete(true); }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { await Task.Delay(150); }
                }
                if (Directory.Exists(root.FullName)) Console.WriteLine("WebView2 still has a temporary profile open.");
                app.Shutdown(code);
            }
        };
        return app.Run();
    }

    private static async Task Check(string root, string? screenshots)
    {
        string book = Path.Combine(root, "source.txt"), renamed = Path.Combine(root, "renamed.txt");
        string unrelated = Path.Combine(root, "other.txt"), backup = Path.Combine(root, "migration.zpdfbackup");
        await File.WriteAllTextAsync(book,"第一章\nStart of book.\n\n第二章\nA unique passage for migration.\n");
        File.Copy(book, renamed);
        await File.WriteAllTextAsync(unrelated,"Another edition");
        var handler = new OfflineHandler();
        using var http = new HttpClient(handler);
        ReaderWindow? reader = null;
        WebView2 view = null!;
        bool second = false;

        string[] Pick(FileDialog dialog) => dialog switch
        {
            SaveFileDialog when !second && dialog.DefaultExt.TrimStart('.') == "zpdfbackup" => [backup],
            OpenFileDialog when second && dialog.DefaultExt.TrimStart('.') == "zpdfbackup" => [backup],
            OpenFileDialog { Multiselect: true } when second => [unrelated,renamed],
            _ => throw new Exception("Unexpected picker " + dialog.Title)
        };
        void Start(string name, string? launch)
        {
            var folder = Directory.CreateDirectory(Path.Combine(root, name)).FullName;
            var credentials = new NoCredentials();
            reader = new ReaderWindow(launch, Path.Combine(folder, "WebView2"),
                new ReadingLibrary(Path.Combine(folder, "library.json")), new OcrService(Path.Combine(folder, "ocr")),
                new TranslationService(Path.Combine(folder, "translation.json"), http, credentials),
                new QaService(Path.Combine(folder, "qa.json"), http, credentials), Pick)
            {
                ShowInTaskbar = false, ShowActivated = false, WindowStartupLocation = WindowStartupLocation.Manual,
                Left = -8000, Top = -8000, Width = 1040, Height = 760
            };
            view = (WebView2)reader.Content;
            reader.Show();
        }
        async Task Wait(string expression, string description)
        {
            for (int i=0; i<240; i++)
            {
                if (view.CoreWebView2 != null)
                {
                    if (await view.ExecuteScriptAsync("Boolean("+expression+")") == "true") return;
                    if (await view.ExecuteScriptAsync("!!document.querySelector('#backupStatus[data-error]')") == "true") break;
                }
                await Task.Delay(100);
            }
            var status = view.CoreWebView2 == null ? "No webview" : await view.ExecuteScriptAsync(
                "[document.title,document.querySelector('#status')?.textContent,document.querySelector('#backupStatus')?.textContent]");
            throw new Exception("Timed out: "+description+" "+status);
        }
        Task Click(string selector) => view.ExecuteScriptAsync("document.querySelector("+JsonSerializer.Serialize(selector)+").click()");
        async Task CloseProfile()
        {
            var exit = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            view.CoreWebView2.Environment.BrowserProcessExited += (_, _) => exit.TrySetResult();
            reader!.Close();
            await Task.WhenAny(exit.Task, Task.Delay(TimeSpan.FromSeconds(5)));
        }
        async Task Snap(string name)
        {
            if (screenshots == null) return;
            Directory.CreateDirectory(screenshots);
            await Task.Delay(300);
            using var file = new FileStream(Path.Combine(screenshots, name+".png"), FileMode.CreateNew);
            await view.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, file);
        }
        async Task Settings()
        {
            await Click("#settingsBtn");
            await Wait("document.querySelector('#settings').open && !document.querySelector('#backupManage').disabled", "settings");
            await Click("#backupManage");
            await Wait("document.querySelector('#readingBackup').open", "backup dialog");
        }
        const string chapter = "document.querySelector('#ebookView iframe')?.contentDocument?.body?.innerText.includes('unique passage')";
        Start("source",book);
        await Wait("document.querySelector('#chapters')?.options.length===2 && !document.querySelector('#qaToggle').disabled","open TXT");
        await Click("#chapterNext");
        await Wait(chapter,"second chapter");
        await Click("#annotationsToggle");
        await Click("#annotationsPanel .annotationTools button");
        await Wait("document.querySelector('.annotationActions button')","bookmark");
        await Click(".annotationActions button");
        await view.ExecuteScriptAsync("document.querySelector('.annotationEditor textarea').value='迁移测试笔记'; document.querySelector('.annotationEditor').requestSubmit()");
        await Wait("document.querySelector('.annotationItem p')?.textContent==='迁移测试笔记'", "note");
        await Click("#enableTranslation");
        await Wait("document.querySelector('#enableTranslation').checked && !document.querySelector('#enableTranslation').disabled","translation preference");
        await Settings();
        await Snap("export");
        await Click("#backupSave");
        await Wait("document.querySelector('#backupStatus').textContent.includes('备份已保存')", "write backup");
        if (!File.Exists(backup)) throw new Exception("Missing output.");
        await CloseProfile();
        second = true;
        Start("target",null);
        await Wait("document.querySelector('#welcome') && !document.querySelector('#welcome').hidden && document.querySelector('#settingsBtn').onclick", "empty second shelf");
        async Task Preview(bool fromShelf = false)
        {
            await Click(fromShelf ? "#restoreMain" : "#backupOpen");
            await Wait("!document.querySelector('#backupPreview').hidden && !document.querySelector('#backupApply').disabled","preview");
        }
        await Preview(true);
        await Wait("document.querySelectorAll('#backupCounts dd')[4].textContent==='1'","bookmark note count");
        await Snap("preview");
        await Click("#backupBack");
        await Wait("document.querySelector('#backupPreview').hidden && !document.querySelector('.bookOpen')","cancel preview");
        await Preview();
        await Click("#backupApply");
        await Wait("document.querySelector('#backupStatus').textContent.includes('已新增') && document.querySelector('.bookOpen')","restore");
        await Preview();
        await Click("#backupApply");
        await Wait("document.querySelector('#backupStatus').textContent.includes('没有新增') && !document.querySelector('#backupClose').disabled","deduplication");
        await Click("#backupClose");
        await Snap("locate");
        await Click("#matchBooks");
        await Wait("document.querySelector('#missingBooks').hidden && document.querySelectorAll('.bookOpen').length===1","match original");
        await Click(".bookOpen");
        await Wait(chapter+" && !document.querySelector('#qaToggle').disabled","return to original chapter");
        await Click("#annotationsToggle");
        await Wait("document.querySelectorAll('.annotationItem').length===1 && document.querySelector('.annotationItem p')?.textContent==='迁移测试笔记' && !document.querySelector('#enableTranslation').checked","restored note and no automatic translation");
        await Snap("restored");
        await CloseProfile();
        if (handler.Attempts != 0) throw new Exception("An offline action attempted to send data.");
        Console.WriteLine("Desktop migration passed: separate WebView2 profiles, backup, preview, cancel, retry, rename, batch matching, chapter, note, no network calls.");
    }

    private sealed class OfflineHandler : HttpMessageHandler
    {
        public int Attempts;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Interlocked.Increment(ref Attempts);
            throw new NotSupportedException();
        }
    }
    private sealed class NoCredentials : ICredentialStore
    {
        public string? Read(string name) => null;
        public void Write(string name, string secret) => throw new NotSupportedException();
        public void Delete(string name) => throw new NotSupportedException();
    }
}
