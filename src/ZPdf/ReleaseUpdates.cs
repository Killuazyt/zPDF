using System.IO;
using System.Net.Http;
using System.Text.Json;

namespace ZPdf;

internal static class ReleaseUpdates
{
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromSeconds(12) };

    internal static async Task<object> CheckAsync(CancellationToken token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get,
            "https://api.github.com/repos/Killuazyt/zPDF/releases/latest");
        var installed = typeof(ReleaseUpdates).Assembly.GetName().Version!;
        request.Headers.UserAgent.ParseAdd("zPDF/" + installed.ToString(3));
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        using var response = await Client.SendAsync(request, token);
        response.EnsureSuccessStatusCode();
        using var release = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(token));
        var tag = release.RootElement.GetProperty("tag_name").GetString()?.TrimStart('v', 'V');
        if (!Version.TryParse(tag, out var latest)) throw new InvalidDataException("无法读取发布版本。");
        return new { latest = latest.ToString(), newer = latest > installed };
    }
}
